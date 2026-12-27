package dev.aicenter.mobile.controls;

import android.content.Context;
import android.content.SharedPreferences;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.JSObject;
import com.getcapacitor.JSArray;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.util.Map;
import java.util.TreeMap;

/** 只有受保护的网关处理器装好后才可以开放授权操作。 */
@CapacitorPlugin(name="MobileControls")
public final class MobileControls extends Plugin {
    private static GatewayPolicy policy;
    private static volatile boolean enforcing;
    public static synchronized GatewayPolicy policy(Context app){
        if(policy==null){
            SharedPreferences p=app.getApplicationContext().getSharedPreferences("ac_client_policy_v1",Context.MODE_PRIVATE);
            policy=new GatewayPolicy(new GatewayPolicy.Store(){
                @Override public Map<String,String> read(){
                    Map<String,String> copy=new TreeMap<>();
                    for(Map.Entry<String,?> e:p.getAll().entrySet())copy.put(e.getKey(),(String)e.getValue());
                    return copy;
                }
                @Override public void commit(Map<String,String> state){
                    SharedPreferences.Editor editor=p.edit().clear();
                    for(Map.Entry<String,String> e:state.entrySet())editor.putString(e.getKey(),e.getValue());
                    if(!editor.commit()){enforcing=false;throw new IllegalStateException("storage");}
                }
            });
        }
        return policy;
    }
    public static void gatewayEnforcing(boolean active){enforcing=active;}
    @Override public void load(){
        // 已按用户要求关闭全局 FLAG_SECURE，这里不再调用 ScreenPrivacy。
    }
    @PluginMethod public void status(PluginCall call){
        getActivity().runOnUiThread(()->{
            JSObject o=new JSObject();
            o.put("secure",(getActivity().getWindow().getAttributes().flags & android.view.WindowManager.LayoutParams.FLAG_SECURE)!=0);
            o.put("enforcing",enforcing);call.resolve(o);
        });
    }
    @PluginMethod public void clients(PluginCall call){
        try{
            JSArray rows=new JSArray();
            for(Map<String,String> row:policy(getContext()).list(System.currentTimeMillis())){
                JSObject entry=new JSObject();for(Map.Entry<String,String> e:row.entrySet())entry.put(e.getKey(),e.getValue());
                rows.put(entry);
            }
            JSObject o=new JSObject();o.put("rows",rows);call.resolve(o);
        }catch(Exception ex){call.reject("无法读取客户端");}
    }
    @PluginMethod public void issue(PluginCall call){
        if(!enforcing){call.reject("尚未接入网关");return;}
        try{
            Map<String,String> row=policy(getContext()).issue(call.getString("label"),call.getInt("calls"),call.getInt("hours"),System.currentTimeMillis());
            try{
              android.content.ClipboardManager cb=(android.content.ClipboardManager)getContext().getSystemService(Context.CLIPBOARD_SERVICE);
              android.content.ClipData value=android.content.ClipData.newPlainText("AI Center",row.get("key"));
              if(android.os.Build.VERSION.SDK_INT>=24){
                android.os.PersistableBundle extras=new android.os.PersistableBundle();
                extras.putBoolean("android.content.extra.IS_SENSITIVE",true);
                value.getDescription().setExtras(extras);
              }
              cb.setPrimaryClip(value);
            }catch(Exception ex){policy(getContext()).revoke(row.get("id"));throw ex;}
            JSObject o=new JSObject();o.put("id",row.get("id"));call.resolve(o);
        }catch(Exception ex){call.reject("无法签发，请检查参数");}
    }
    @PluginMethod public void revoke(PluginCall call){
        try{JSObject o=new JSObject();o.put("revoked",policy(getContext()).revoke(call.getString("id")));call.resolve(o);}
        catch(Exception ex){call.reject("撤销失败");}
    }
}
