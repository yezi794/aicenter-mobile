// 使用本机模拟数据，绝不发起网络请求。
import { strict as assert } from 'node:assert'
import { build } from 'esbuild'
const out=await build({entryPoints:['src/api/loomy-points.ts'],bundle:true,format:'esm',write:false})
const {parseLoomy,describeParts}=await import('data:text/javascript;base64,'+Buffer.from(out.outputFiles[0].contents).toString('base64'))
const parse=data=>parseLoomy(200,{code:0,data})
const example=parse({balance:'13,693',dailyBalance:0,records:[{amount:2307}],total:7})
assert.equal(example.amount,13693)
assert.equal(describeParts(example.parts),'长期积分 13,693 · 今日可用积分 0')
assert.equal(parse({longTermPoints:21,todayAvailablePoints:4}).amount,25)
assert.equal(parse({availableBalance:0}).amount,0)
assert.equal(parse({balance:0,dailyBalance:0}).amount,0)
assert.equal(parse({balance:3,dailyBalance:2,availableBalance:5}).amount,5)
assert.equal(parseLoomy(200,{code:'000000',result:{balance:21,dailyBalance:0}}).amount,21)
for(const v of [{total:13693},{list:[{balance:2307}]},{availablePoints:0},{dailyBalance:0},{balance:'1,2',dailyBalance:0},{balance:' ',dailyBalance:'0'},{balance:-1,dailyBalance:0},{balance:13693,dailyBalance:0,availableBalance:0},{balance:15},{totalPoints:2307},{}]){
 const x=parse(v)
 assert.equal(x.status,'unknown')
 assert.equal(x.amount,undefined)
}
for(const s of [401,403,429,500])assert.equal(parseLoomy(s,{data:{availableBalance:5}}).status,'fail')
for(const payload of [null,[],{success:false,data:{availableBalance:9}},{code:402,message:'private',data:{availableBalance:40}}]){
 const x=parseLoomy(200,payload)
 assert.equal(x.status,'fail')
 assert.ok(!JSON.stringify(x).includes('private'))
}
console.log('PASS Loomy offline points, zero, incomplete, conflicting, unauthorized, private fields')
