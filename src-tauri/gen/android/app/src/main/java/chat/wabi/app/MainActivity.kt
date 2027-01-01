package chat.wabi.app

import android.content.Context
import android.content.Intent
import android.os.Bundle
import android.webkit.WebView

class MainActivity : TauriActivity() {
  // The store for sign-ins needs the app's context (src/secure_auth.rs).
  private external fun initNdkContext(context: Context)

  override fun onCreate(savedInstanceState: Bundle?) {
    // Android made this window again and hands it the first intent once more. A share in it was taken then.
    if (savedInstanceState != null && (intent?.action == Intent.ACTION_SEND || intent?.action == Intent.ACTION_SEND_MULTIPLE)) {
      intent = Intent(Intent.ACTION_MAIN)
    }
    super.onCreate(savedInstanceState)
    initNdkContext(this.applicationContext)
  }

  // A share can arrive before Tauri has loaded its plugins, when Android ended Wabi in the background
  // and makes it again. Kept here, PhoneSharePlugin finds it when it loads or when the window is back.
  override fun onNewIntent(intent: Intent) {
    setIntent(intent)
    super.onNewIntent(intent)
  }

  // Otherwise Android opens a link with target="_blank" in place of Wabi, and a call that is
  // running ends. Like this it asks for another window; nobody makes one, so nothing opens, as on
  // a computer. The page hands such links on (outsideLinks.ts).
  override fun onWebViewCreate(webView: WebView) {
    super.onWebViewCreate(webView)
    webView.settings.setSupportMultipleWindows(true)
  }
}
