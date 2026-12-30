package chat.wabi.app

import android.os.Bundle
import android.webkit.WebView
import androidx.activity.enableEdgeToEdge

class MainActivity : TauriActivity() {
  override fun onCreate(savedInstanceState: Bundle?) {
    enableEdgeToEdge()
    super.onCreate(savedInstanceState)
  }

  // Otherwise Android opens a link with target="_blank" in place of Wabi, and a call that is
  // running ends. Like this it asks for another window; nobody makes one, so nothing opens, as on
  // a computer. The page hands such links on (outsideLinks.ts).
  override fun onWebViewCreate(webView: WebView) {
    super.onWebViewCreate(webView)
    webView.settings.setSupportMultipleWindows(true)
  }
}
