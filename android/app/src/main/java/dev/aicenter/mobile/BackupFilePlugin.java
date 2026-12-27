package dev.aicenter.mobile;

import android.content.ContentValues;
import android.net.Uri;
import android.os.Build;
import android.os.Environment;
import android.provider.MediaStore;
import android.util.Base64;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.io.File;
import java.io.FileOutputStream;
import java.io.OutputStream;

/**
 * 把文本/二进制文件存到系统「下载/AICenter」目录，供备份导出用。
 *
 * 为什么不用 @capacitor/filesystem 的 Directory.Documents：Android 11+ 上那套走公共
 * Documents 目录会被分区存储拦下，抛错后网页端只能退化成 blob 下载，在 WebView 里
 * 等于什么都没发生。这里改用 MediaStore.Downloads（API 29+，**不需要任何存储权限**），
 * 老系统则退化到 App 专属外部目录。
 */
@CapacitorPlugin(name = "BackupFile")
public class BackupFilePlugin extends Plugin {

    @PluginMethod
    public void save(PluginCall call) {
        final String name = call.getString("name", "aicenter-backup.json");
        final String mime = call.getString("mime", "application/json");
        final String b64 = call.getString("base64", "");
        if (b64 == null || b64.isEmpty()) {
            call.reject("没有内容可保存");
            return;
        }
        // 小文件（几十 KB）同步写即可；出错回明确原因，别静默。
        try {
            byte[] data = Base64.decode(b64, Base64.DEFAULT);
            String where;
            if (Build.VERSION.SDK_INT >= 29) {
                ContentValues cv = new ContentValues();
                cv.put(MediaStore.MediaColumns.DISPLAY_NAME, name);
                cv.put(MediaStore.MediaColumns.MIME_TYPE, mime);
                cv.put(MediaStore.MediaColumns.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS + "/AICenter");
                Uri uri = getContext().getContentResolver().insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, cv);
                if (uri == null) throw new IllegalStateException("系统没给下载目录的写入入口");
                try (OutputStream os = getContext().getContentResolver().openOutputStream(uri)) {
                    if (os == null) throw new IllegalStateException("打不开下载文件");
                    os.write(data);
                    os.flush();
                }
                where = "下载/AICenter/" + name;
            } else {
                File dir = getContext().getExternalFilesDir(Environment.DIRECTORY_DOCUMENTS);
                if (dir == null) dir = new File(getContext().getFilesDir(), "backup");
                File sub = new File(dir, "AICenter");
                if (!sub.exists() && !sub.mkdirs()) throw new IllegalStateException("建目录失败");
                File f = new File(sub, name);
                try (FileOutputStream fos = new FileOutputStream(f)) {
                    fos.write(data);
                    fos.flush();
                }
                where = f.getAbsolutePath();
            }
            JSObject ret = new JSObject();
            ret.put("ok", true);
            ret.put("where", where);
            ret.put("bytes", data.length);
            call.resolve(ret);
        } catch (Exception e) {
            JSObject ret = new JSObject();
            ret.put("ok", false);
            ret.put("error", e.getMessage() != null ? e.getMessage() : String.valueOf(e));
            call.resolve(ret);
        }
    }
}