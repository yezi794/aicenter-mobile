package dev.aicenter.mobile.controls;

import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.SecureRandom;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Map;
import java.util.TreeMap;
import java.util.List;

/** App 内单进程、单实例。Store.commit 须原子提交；本类不访问网络。 */
public final class GatewayPolicy {
    public interface Store {
        Map<String,String> read();
        void commit(Map<String,String> state);
    }
    public static final class Decision {
        public final int status;
        public final String requestId;
        public final String clientId;
        public boolean accepted() { return status==200; }
        private Decision(int code, String rid, String cid) { status=code; requestId=rid; clientId=cid; }
    }
    private static final SecureRandom RNG=new SecureRandom();
    private final Store store;
    private static String hex(byte[] values) {
        char[] chars="0123456789abcdef".toCharArray();
        StringBuilder out=new StringBuilder();
        for(byte b:values)out.append(chars[(b>>>4)&15]).append(chars[b&15]);
        return out.toString();
    }
    private static String nonce(int size){byte[] b=new byte[size];RNG.nextBytes(b);return hex(b);}
    private static String hash(String value) {
        try{return hex(MessageDigest.getInstance("SHA-256").digest(value.getBytes(StandardCharsets.UTF_8)));}
        catch(Exception ex){throw new IllegalStateException("SHA-256 unavailable",ex);}
    }
    public static boolean validRequestId(String value){
        return value!=null && value.matches("ac-[a-f0-9]{32}");
    }
    /** 仅来自已完成身份验证的本机或中继任务。 */
    public static String internalTrace(String header){
        if(header==null||header.isEmpty())return "ac-"+nonce(16);
        if(!validRequestId(header))throw new IllegalArgumentException("invalid request identifier");
        return header;
    }
    public GatewayPolicy(Store store){this.store=store;}
    private static String get(Map<String,String> data,String id,String field){return data.get(id+"."+field);}
    public synchronized Map<String,String> issue(String label,int calls,int hours,long now){
        if(label==null||label.trim().isEmpty()||label.length()>48||calls<=0||calls>100000||hours<1||hours>8760)
            throw new IllegalArgumentException("invalid grant");
        Map<String,String> d=new TreeMap<>(store.read());
        String id=nonce(12),key="ac-phone-"+nonce(32);
        d.put(id+".name",label.trim());d.put(id+".hash",hash(key));d.put(id+".used","0");
        d.put(id+".limit",String.valueOf(calls));d.put(id+".until",String.valueOf(now+hours*3600000L));
        store.commit(d);
        Map<String,String> result=new TreeMap<>(); result.put("id",id);result.put("key",key);return result;
    }
    public synchronized List<Map<String,String>> list(long now){
        Map<String,String> d=store.read();List<Map<String,String>> out=new ArrayList<>();
        for(String k:d.keySet()){
            if(!k.endsWith(".name"))continue;
            String id=k.substring(0,k.length()-5);
            Map<String,String> item=new TreeMap<>();item.put("id",id);
            for(String field:Arrays.asList("name","used","limit","until"))item.put(field,get(d,id,field));
            item.put("state",get(d,id,"hash")==null?"revoked":
                Long.parseLong(get(d,id,"until"))<=now?"expired":
                Integer.parseInt(get(d,id,"used"))>=Integer.parseInt(get(d,id,"limit"))?"exhausted":"active");
            out.add(item);
        }
        return out;
    }
    public synchronized boolean revoke(String id){
        if(id==null||!id.matches("[0-9a-f]{24}"))return false;
        Map<String,String> d=new TreeMap<>(store.read());if(d.remove(id+".hash")==null)return false;
        for(String k:new ArrayList<>(d.keySet()))if(k.startsWith(id+".req."))d.remove(k);
        store.commit(d);return true;
    }
    public synchronized Decision admit(String method,String path,String authorization,String external,long now){
        boolean chat="POST".equals(method)&&"/v1/chat/completions".equals(path);
        if(!chat&&!("GET".equals(method)&&"/v1/models".equals(path)))return new Decision(404,null,null);
        if(authorization==null||!authorization.matches("(?i)Bearer ac-phone-[a-f0-9]{64}"))return new Decision(401,null,null);
        if(external!=null&&!external.matches("[-A-Za-z0-9._:]{1,128}"))return new Decision(400,null,null);
        Map<String,String> d=new TreeMap<>(store.read());String id=null;
        byte[] target=hash(authorization.substring(7)).getBytes(StandardCharsets.UTF_8);
        for(String k:d.keySet()){
            if(k.endsWith(".hash")&&MessageDigest.isEqual(target,d.get(k).getBytes(StandardCharsets.UTF_8)))
                id=k.substring(0,k.length()-5);
        }
        if(id==null||Long.parseLong(get(d,id,"until"))<=now)return new Decision(401,null,null);
        String rid="ac-"+nonce(16);
        if(!chat)return new Decision(200,rid,id);
        String k=external==null?null:id+".req."+hash(external);
        if(k!=null&&d.containsKey(k))return new Decision(409,d.get(k),id);
        int used=Integer.parseInt(get(d,id,"used"));
        if(used>=Integer.parseInt(get(d,id,"limit")))return new Decision(429,null,id);
        if(k!=null)d.put(k,rid);
        d.put(id+".used",String.valueOf(used+1));
        store.commit(d);
        return new Decision(200,rid,id);
    }
}
