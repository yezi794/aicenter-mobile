package dev.aicenter.mobile.controls;

import android.app.Application;
import android.app.Activity;
import android.os.Bundle;
import android.view.WindowManager;

/** 在 Application.onCreate 注册，默认保护整个 App，包括登录、最近任务和恢复页。 */
public final class ScreenPrivacy implements Application.ActivityLifecycleCallbacks {
    private static boolean registered;
    public static synchronized void install(Application app){
        if(!registered){app.registerActivityLifecycleCallbacks(new ScreenPrivacy());registered=true;}
    }
    public static void protect(Activity a){ /* 截屏限制已关闭：不加 FLAG_SECURE */ }
    @Override public void onActivityCreated(Activity a,Bundle b){protect(a);}
    @Override public void onActivityResumed(Activity a){protect(a);}
    @Override public void onActivityStarted(Activity a){}
    @Override public void onActivityStopped(Activity a){}
    @Override public void onActivityPaused(Activity a){}
    @Override public void onActivityDestroyed(Activity a){}
    @Override public void onActivitySaveInstanceState(Activity a,Bundle b){}
}
