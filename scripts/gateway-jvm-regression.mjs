// 网关 CORS 预检与流式/单位解析回归（编译真实 GatewayServer.java 在宿主机 JVM 运行，不访问外网）
// 运行：node scripts/gateway-jvm-regression.mjs（JAVA_HOME 指向 JDK 21，或 PATH 中有 javac/java；无 python playwright 时自动跳过浏览器实测）
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import net from 'node:net'
import { spawn, execFile, execFileSync } from 'node:child_process'
import { promisify } from 'node:util'
const execFileP = promisify(execFile)
import { fileURLToPath } from 'node:url'

const PROJ = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'aicenter-gw-reg-'))
let failed = 0
const assert = (cond, msg) => {
  if (cond) console.log('PASS:', msg)
  else { failed += 1; console.error('FAIL:', msg) }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer()
    srv.listen(0, '127.0.0.1', () => {
      const p = srv.address().port
      srv.close(() => resolve(p))
    })
    srv.on('error', reject)
  })
}

const javaHome = process.env.JAVA_HOME || ''
const javac = javaHome ? path.join(javaHome, 'bin', 'javac') : 'javac'
const java = javaHome ? path.join(javaHome, 'bin', 'java') : 'java'

let gwProc = null
let webSrv = null
try {
  fs.writeFileSync(path.join(TMP, 'GatewayHarness.java'), `
import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import java.io.*;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.util.*;
import java.util.concurrent.atomic.AtomicInteger;
import dev.aicenter.mobile.gateway.GatewayServer;

public class GatewayHarness {
    public static void main(String[] args) throws Exception {
        int gwPort = Integer.parseInt(args[0]);
        int upPort = Integer.parseInt(args[1]);
        String upstreamBase = "http://127.0.0.1:" + upPort + "/v1";
        List<String> calls = Collections.synchronizedList(new ArrayList<String>());
        AtomicInteger postCount = new AtomicInteger();

        HttpServer up = HttpServer.create(new InetSocketAddress("127.0.0.1", upPort), 0);
        up.createContext("/v1/chat/completions", ex -> {
            byte[] body = ex.getRequestBody().readAllBytes();
            String text = new String(body, StandardCharsets.UTF_8);
            if (!"POST".equals(ex.getRequestMethod())) { respond(ex, 405, "application/json", "{}"); return; }
            postCount.incrementAndGet();
            if (text.contains("corr-test")) {
                String sse = "data: {\\"id\\":\\"c\\",\\"choices\\":[],\\"usage\\":{\\"prompt_tokens\\":10,\\"completion_tokens\\":1,\\"total_tokens\\":11}}\\n\\n"
                    + "data: {\\"id\\":\\"c\\",\\"choices\\":[],\\"usage\\":{\\"prompt_tokens\\":8,\\"completion_tokens\\":7,\\"total_tokens\\":15}}\\n\\n"
                    + "data: [DONE]\\n\\n";
                ex.getResponseHeaders().set("Content-Type", "text/event-stream");
                ex.sendResponseHeaders(200, 0);
                ex.getResponseBody().write(sse.getBytes(StandardCharsets.UTF_8));
                ex.getResponseBody().close();
            } else if (text.contains("sci-test")) {
                respond(ex, 200, "application/json", "{\\"usage\\":{\\"prompt_tokens\\":2,\\"completion_tokens\\":1,\\"total_tokens\\":3},\\"credits\\":1e-5}");
            } else if (text.contains("sci-dec-test")) {
                respond(ex, 200, "application/json", "{\\"usage\\":{\\"prompt_tokens\\":2,\\"completion_tokens\\":1,\\"total_tokens\\":3},\\"credits\\":0.00001}");
            } else if (text.contains("credit-only")) {
                respond(ex, 200, "application/json", "{\\"usage\\":{\\"credits\\":0.5},\\"credits\\":0.5}");
            } else if (text.contains("zero-token")) {
                respond(ex, 200, "application/json", "{\\"usage\\":{\\"prompt_tokens\\":0,\\"completion_tokens\\":0,\\"total_tokens\\":0},\\"credits\\":0.5}");
            } else if (text.contains("\\"stream\\":true")) {
                String sse = "data: {\\"id\\":\\"1\\",\\"choices\\":[{\\"delta\\":{\\"content\\":\\"OK\\"}}],\\"usage\\":{\\"prompt_tokens\\":4,\\"completion_tokens\\":6,\\"total_tokens\\":10}}\\n\\n"
                    + "data: {\\"id\\":\\"1\\",\\"choices\\":[{\\"delta\\":{\\"content\\":\\"!\\"}}],\\"usage\\":{\\"prompt_tokens\\":6,\\"completion_tokens\\":10,\\"total_tokens\\":16},\\"cost\\":0.25}\\n\\n"
                    + "data: [DONE]\\n\\n";
                ex.getResponseHeaders().set("Content-Type", "text/event-stream");
                ex.sendResponseHeaders(200, 0);
                ex.getResponseBody().write(sse.getBytes(StandardCharsets.UTF_8));
                ex.getResponseBody().close();
            } else if (text.contains("credit-test")) {
                respond(ex, 200, "application/json", "{\\"choices\\":[{\\"message\\":{\\"content\\":\\"OK\\"}}],\\"usage\\":{\\"prompt_tokens\\":7,\\"completion_tokens\\":3,\\"total_tokens\\":10},\\"credits\\":1.5}");
            } else {
                respond(ex, 200, "application/json", "{\\"choices\\":[{\\"message\\":{\\"content\\":\\"OK\\"}}],\\"usage\\":{\\"prompt_tokens\\":7,\\"completion_tokens\\":3,\\"total_tokens\\":10},\\"cost\\":0.25}");
            }
        });
        up.createContext("/__stats", ex -> {
            if (ex.getRequestURI().getPath().equals("/__stats/reset")) { postCount.set(0); }
            respond(ex, 200, "application/json", "{\\"postCount\\":" + postCount.get() + "}");
        });
        up.createContext("/__calls", ex -> {
            StringBuilder sb = new StringBuilder("[");
            synchronized (calls) {
                for (int i = 0; i < calls.size(); i++) { if (i > 0) sb.append(","); sb.append("\\"").append(calls.get(i)).append("\\""); }
            }
            sb.append("]");
            respond(ex, 200, "application/json", sb.toString());
        });
        up.start();

        String cfg = "fixture\\tFixture\\t1\\t" + upstreamBase + "\\tup-key\\tfixture,cost-only,credit-test,corr-test,sci-test,sci-dec-test,credit-only,zero-token";
        GatewayServer gw = new GatewayServer(GatewayServer.snapshot(cfg, gwPort, "test-key"),
            (channelId, model, prompt, completion, total, credits, failed, usageKnown) ->
                calls.add(model + "|" + prompt + "|" + completion + "|" + total + "|" + (credits == null ? "null" : credits) + "|" + usageKnown));
        gw.start();
        System.out.println("READY");
        Thread.sleep(120000);
    }

    private static void respond(HttpExchange ex, int code, String ct, String body) throws IOException {
        byte[] b = body.getBytes(StandardCharsets.UTF_8);
        ex.getResponseHeaders().set("Content-Type", ct);
        ex.sendResponseHeaders(code, b.length);
        ex.getResponseBody().write(b);
        ex.getResponseBody().close();
    }
}`)

  execFileSync(javac, [
    '-d', TMP,
    path.join(PROJ, 'android/app/src/main/java/dev/aicenter/mobile/gateway/Channel.java'),
    path.join(PROJ, 'android/app/src/main/java/dev/aicenter/mobile/gateway/GatewayServer.java'),
    path.join(TMP, 'GatewayHarness.java'),
  ], { stdio: 'pipe' })

  const [gwPort, upPort, webPort] = [await freePort(), await freePort(), await freePort()]
  gwProc = spawn(java, ['-cp', TMP, 'GatewayHarness', String(gwPort), String(upPort)], { stdio: ['ignore', 'pipe', 'pipe'] })
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('网关 JVM 启动超时')), 20000)
    let buf = ''
    gwProc.stdout.on('data', (d) => { buf += d.toString(); if (buf.includes('READY')) { clearTimeout(timer); resolve() } })
    gwProc.stderr.on('data', (d) => process.stderr.write(d))
    gwProc.on('exit', (code) => { clearTimeout(timer); reject(new Error('网关 JVM 提前退出 ' + code)) })
  })

  const gwBase = `http://127.0.0.1:${gwPort}`
  const pre = await fetch(`${gwBase}/v1/chat/completions`, {
    method: 'OPTIONS',
    headers: {
      Origin: `http://127.0.0.1:${webPort}`,
      'Access-Control-Request-Method': 'POST',
      'Access-Control-Request-Headers': 'authorization,content-type,x-aicenter-source,x-aicenter-request-id',
    },
  })
  const allow = (pre.headers.get('access-control-allow-headers') || '').toLowerCase()
  assert(pre.status === 204 && allow.includes('x-aicenter-source') && allow.includes('x-aicenter-request-id'),
    `#01：OPTIONS 预检 204 且 Allow-Headers 含 x-aicenter-source / x-aicenter-request-id（实际 ${pre.status}：${allow}）`)

  async function calls() { return (await (await fetch(`http://127.0.0.1:${upPort}/__calls`)).json()) }
  async function postChat(body, extraHeaders = {}) {
    return fetch(`${gwBase}/v1/chat/completions`, {
      method: 'POST',
      headers: { Authorization: 'Bearer test-key', 'Content-Type': 'application/json', ...extraHeaders },
      body: JSON.stringify(body),
    })
  }
  async function waitCalls(n) {
    for (let i = 0; i < 40; i++) {
      const c = await calls()
      if (c.length >= n) return c
      await sleep(50)
    }
    return calls()
  }

  await (await postChat({ model: 'cost-only', messages: [] })).text()
  let c = await waitCalls(1)
  assert(c[0] === 'cost-only|7|3|10|null|true', `#10：非流式 USD cost 0.25 不被当成积分（记录为 ${c[0]}）`)

  await (await postChat({ model: 'credit-test', messages: [] })).text()
  c = await waitCalls(2)
  assert(c[1] === 'credit-test|7|3|10|1.5|true', `#10：明确积分字段 credits:1.5 仍正确解析（记录为 ${c[1]}）`)

  await (await postChat({ model: 'fixture', stream: true, messages: [] })).text()
  c = await waitCalls(3)
  assert(c[2] === 'fixture|6|10|16|null|true', `#10：流式两个累计 usage（total 10→16）记为最终 16 而非 10（记录为 ${c[2]}）`)

  await (await postChat({ model: 'sci-test', messages: [] })).text()
  c = await waitCalls(4)
  await (await postChat({ model: 'sci-dec-test', messages: [] })).text()
  c = await waitCalls(5)
  const sciVal = Number(c[3].split('|')[4])
  const decVal = Number(c[4].split('|')[4])
  assert(Number.isFinite(sciVal) && sciVal === 0.00001 && sciVal === decVal,
    `#sci：credits 为 1e-5 与 0.00001 解析完全一致（实际 ${c[3]} vs ${c[4]}）`)

  await (await postChat({ model: 'corr-test', stream: true, messages: [] })).text()
  c = await waitCalls(6)
  assert(c[5] === 'corr-test|8|7|15|null|true', `#corr：流式修正用量 (10,1,11)->(8,7,15) 整组取最终完整 usage 对象得 (8,7,15)（实际 ${c[5]}）`)

  await (await postChat({ model: 'credit-only', messages: [] })).text()
  c = await waitCalls(7)
  assert(c[6] === 'credit-only|0|0|0|0.5|false', `#usageKnown：只有积分无 token 字段的响应 usageKnown=false（实际 ${c[6]}）`)
  await (await postChat({ model: 'zero-token', messages: [] })).text()
  c = await waitCalls(8)
  assert(c[7] === 'zero-token|0|0|0|0.5|true', `#usageKnown：明确上报 0 Token 的响应 usageKnown=true（实际 ${c[7]}）`)
  const beforeBrowserCalls = c.length

  // 真实 Chromium 跨源浏览器预检 + SSE 读取 + app-chat 不重复记外部流水
  const html = `<!doctype html><html><body><script>
    window.runChat = async (url) => {
      try {
        const res = await fetch(url + '/v1/chat/completions', {
          method: 'POST',
          headers: { Authorization: 'Bearer test-key', 'Content-Type': 'application/json', 'X-AICenter-Source': 'app-chat' },
          body: JSON.stringify({ model: 'fixture', stream: true, messages: [{ role: 'user', content: 'hi' }] })
        })
        const text = await res.text()
        return { ok: true, status: res.status, text }
      } catch (e) {
        return { ok: false, err: String(e) }
      }
    }
  </script></body></html>`
  webSrv = http.createServer((req, res) => { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); res.end(html) })
  await new Promise((r) => webSrv.listen(webPort, '127.0.0.1', r))

  try {
    await fetch(`http://127.0.0.1:${upPort}/__stats/reset`)
    const pyScript = `
import json, sys
from playwright.sync_api import sync_playwright
with sync_playwright() as p:
    browser = p.chromium.launch(executable_path='/usr/local/bin/chromium', args=['--no-sandbox', '--no-proxy-server'])
    page = browser.new_page()
    page.goto('http://127.0.0.1:${webPort}/', wait_until='domcontentloaded', timeout=15000)
    out = page.evaluate('(u) => window.runChat(u)', '${gwBase}')
    print(json.dumps(out))
    browser.close()
`
    const { stdout: outRawText } = await execFileP('python3', ['-c', pyScript], { encoding: 'utf8', timeout: 45000 })
    const outRaw = outRawText.trim()
    const out = JSON.parse(outRaw.split('\n').pop())
    await sleep(150)
    const afterBrowserCalls = await calls()
    const stats = await (await fetch(`http://127.0.0.1:${upPort}/__stats`)).json()
    assert(out.ok && out.status === 200 && out.text.includes('[DONE]'),
      '#01：真实 Chromium 从跨源页面带 X-AICenter-Source 发流式 POST 预检通过并收到 SSE [DONE]')
    assert(stats.postCount === 1, '#01：该浏览器 POST 真实到达上游（不被预检拦截在本地）')
    assert(afterBrowserCalls.length === beforeBrowserCalls,
      '#09：带 X-AICenter-Source: app-chat 的请求到达原生网关且被识别，不重复写外部流水')
  } catch (e) {
    if (process.env.REQUIRE_BROWSER_TEST === '1') throw e
    console.log('SKIP 浏览器实测（本机缺 python playwright / chromium，HTTP 预检与 JVM 测试已完成）：', String(e.message || e).slice(0, 120))
  }

  /* #09 原生流水字段源码与对账口径核对 */
  const pluginSrc = fs.readFileSync(path.join(PROJ, 'android/app/src/main/java/dev/aicenter/mobile/AiGatewayPlugin.java'), 'utf8')
  assert(pluginSrc.includes('row.put("requestId"') && pluginSrc.includes('row.put("creditUnit"'),
    '#09：原生外部流水写入稳定 requestId 与 creditUnit 字段')
} finally {
  if (gwProc) gwProc.kill('SIGKILL')
  if (webSrv) webSrv.close()
  fs.rmSync(TMP, { recursive: true, force: true })
}

if (failed > 0) process.exit(1)
console.log('ALL GATEWAY JVM REGRESSION CHECKS PASSED')
