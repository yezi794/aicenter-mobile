package dev.aicenter.mobile.controls;
import java.util.Map;
import java.util.TreeMap;
public final class UsageTrace {
    public static final String HEADER="X-AICenter-Request-Id";
    public static Map<String,Object> row(String id,String provider,String model,String confirmedAccountId,
            long at,Double receiptCredits,boolean failed){
        if(!GatewayPolicy.validRequestId(id)||provider==null||provider.isEmpty()||model==null||model.isEmpty()||at<=0)
            throw new IllegalArgumentException("incomplete usage trace");
        Map<String,Object> result=new TreeMap<>();
        result.put("traceVersion",1);result.put("at",at);result.put("requestId",id);result.put("provider",provider);
        result.put("model",model);result.put("failed",failed);
        if(confirmedAccountId!=null&&!confirmedAccountId.isEmpty())result.put("accountId",confirmedAccountId);
        if(receiptCredits!=null&&!receiptCredits.isInfinite()&&!receiptCredits.isNaN()&&receiptCredits>=0){
            result.put("credits",receiptCredits);result.put("creditUnit","credit");
        }
        return result;
    }
}
