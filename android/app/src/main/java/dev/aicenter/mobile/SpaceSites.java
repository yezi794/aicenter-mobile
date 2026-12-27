package dev.aicenter.mobile;

// Matched against the host catalog in plugins35.test.mjs.
final class SpaceSites {
    static String url(String id) {
        if (id == null) return null;
        switch (id) {
            case "buddy": return "https://www.codebuddy.cn/";
            case "workbuddy": return "https://www.workbuddy.ai/";
            case "qoder": return "https://qoder.com/users/sign-in";
            case "qodercn": return "https://qoder.cn/";
            case "trae": return "https://www.trae.cn/login";
            case "raccoon": return "https://xiaohuanxiong.com/";
            case "minimax": return "https://platform.minimax.cn/user-center/basic-information/interface-key";
            case "minimaxintl": return "https://platform.minimax.io/user-center/basic-information/interface-key";
            case "accio": return "https://www.accio.com/";
            case "astudio": return "https://agent.xfyun.cn/overview/";
            case "agnescode": return "https://agnes-ai.cn/agnescode";
            case "agnescodeintl": return "https://agnes-ai.com/agnescode";
            case "qurwork": return "https://quwork.cn/";
            case "marvis": return "https://marvis.qq.com/";
            case "magicrew": return "https://www.letsmagic.cn/";
            case "magicrewintl": return "https://www.magicrew.ai/";
            case "loomy": return "https://loomy.xunfei.cn/";
            case "doubao": return "https://www.doubao.com/chat/";
            case "todayintl": return "https://today.ai/";
            case "modelscope": return "https://www.modelscope.cn/my/myaccesstoken";
            case "qiniu": return "https://portal.qiniu.com/ai-inference/api-key";
            case "baizhi": return "https://www.baizhi.cloud/";
            case "opencode": return "https://opencode.ai/console/login";
            case "monkeycode": return "https://auth.baizhi.cloud/landing/monkeycode";
            default: return null;
        }
    }

    private SpaceSites() {}
}
