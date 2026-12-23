package chat.wabi.app

import android.app.Activity
import android.content.ClipData
import android.content.ComponentName
import android.content.ContentResolver
import android.content.Intent
import android.net.Uri
import android.os.Parcelable
import android.provider.OpenableColumns
import android.system.Os
import android.webkit.MimeTypeMap
import android.webkit.WebView
import androidx.activity.result.ActivityResult
import androidx.activity.result.PickVisualMediaRequest
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.content.FileProvider
import app.tauri.Logger
import app.tauri.annotation.ActivityCallback
import app.tauri.annotation.Command
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.io.IOException
import java.util.UUID
import java.util.concurrent.Executors

/**
 * Sharing into Wabi, out of Wabi, and the phone's own photo picker. None of them needs a permission.
 *
 * What comes in is from outside: it is copied into the app's cache under a number, never under the
 * name the other app gave it, and stays there until the page takes it (src/phone_share.rs,
 * frontend/src/lib/share/androidShare.ts). Nothing is opened or sent here.
 *
 * Wabi's page reaches these only through the commands in src/phone_share.rs.
 */
@TauriPlugin
class PhoneSharePlugin(private val activity: Activity) : Plugin(activity) {
  /** One thread, so a question about what is waiting is answered after the copying before it. */
  private val worker = Executors.newSingleThreadExecutor()
  private val incoming get() = File(activity.cacheDir, "shared-in")
  private val outgoing get() = File(activity.cacheDir, "shared-out")

  override fun load(webView: WebView) {
    // Photos picked by a page that is gone.
    worker.execute { incoming.listFiles()?.filter { it.name.startsWith(PICKED) }?.forEach { it.deleteRecursively() } }
    receive(activity.intent)
  }

  override fun onNewIntent(intent: Intent) = receive(intent)

  override fun onDestroy() {
    // What was handed over is still copied.
    worker.shutdown()
  }

  private fun receive(intent: Intent?) {
    if (intent == null || (intent.action != Intent.ACTION_SEND && intent.action != Intent.ACTION_SEND_MULTIPLE)) return
    // Opened again from the list of recent apps: that share was taken the first time.
    if (intent.flags and Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY != 0) return
    try {
      val text = intent.getCharSequenceExtra(Intent.EXTRA_TEXT)?.toString().orEmpty()
      val title = (intent.getStringExtra(Intent.EXTRA_SUBJECT) ?: intent.getStringExtra(Intent.EXTRA_TITLE)).orEmpty()
      val files = streams(intent)
      // The activity keeps its last intent; a restart of it must not share this twice.
      activity.intent = Intent(Intent.ACTION_MAIN)
      if (text.isBlank() && title.isBlank() && files.isEmpty()) return
      worker.execute { stage(UUID.randomUUID().toString(), title.take(MAX_TEXT), text.take(MAX_TEXT), files) }
    } catch (error: RuntimeException) {
      // Another app wrote the intent; what cannot be read is not shared.
      Logger.error(TAG, "a shared item could not be read", error)
    }
  }

  @Suppress("DEPRECATION")
  private fun streams(intent: Intent): List<Uri> =
    if (intent.action == Intent.ACTION_SEND_MULTIPLE) {
      intent.getParcelableArrayListExtra<Parcelable>(Intent.EXTRA_STREAM).orEmpty().filterIsInstance<Uri>()
    } else {
      listOfNotNull(intent.getParcelableExtra<Parcelable>(Intent.EXTRA_STREAM) as? Uri)
    }

  /** Copies everything and writes `item.json` last: a folder without it was cut short. */
  private fun stage(id: String, title: String, text: String, uris: List<Uri>): JSObject {
    val folder = File(incoming, id)
    folder.mkdirs()
    val files = JSONArray()
    val left = JSONArray()
    for ((index, uri) in uris.withIndex()) {
      val type = typeOf(uri)
      val name = nameOf(uri, type, index)
      val target = File(folder, index.toString())
      try {
        if (index >= MAX_FILES) throw IOException("too many files")
        copy(uri, target)
        files.put(JSONObject().put("index", index).put("name", name).put("mime", type).put("size", target.length()))
      } catch (error: Exception) {
        Logger.error(TAG, "a file could not be taken over", error)
        target.delete()
        left.put(name)
      }
    }
    val item = JSObject()
    item.put("id", id).put("at", System.currentTimeMillis()).put("title", title).put("text", text).put("files", files).put("left", left)
    File(folder, ITEM).writeText(item.toString())
    return item
  }

  private fun copy(uri: Uri, target: File) {
    // Only what another app hands out. A `file:` address or Wabi's own provider would make Wabi
    // read its own private files and put them in a message.
    val owner = uri.authority.orEmpty().substringAfterLast('@')
    if (uri.scheme != ContentResolver.SCHEME_CONTENT || owner == activity.packageName || owner.startsWith("${activity.packageName}.")) {
      throw IOException("not another app's file")
    }
    val source = activity.contentResolver.openAssetFileDescriptor(uri, "r") ?: throw IOException("no such file")
    source.use {
      val place = try { Os.readlink("/proc/self/fd/${it.parcelFileDescriptor.fd}") } catch (_: Exception) { "" }
      if (ownFolders().any { own -> place.startsWith("$own/") }) throw IOException("Wabi's own file")
      it.createInputStream().use { input ->
        target.outputStream().use { output ->
          val piece = ByteArray(256 * 1024)
          var total = 0L
          while (true) {
            val count = input.read(piece)
            if (count < 0) break
            total += count
            if (total > MAX_BYTES) throw IOException("too large")
            output.write(piece, 0, count)
          }
        }
      }
    }
  }

  private fun ownFolders(): List<String> {
    val folder = File(activity.applicationInfo.dataDir)
    return listOf(folder.path, folder.canonicalPath).distinct()
  }

  private fun typeOf(uri: Uri): String =
    try { activity.contentResolver.getType(uri) } catch (_: Exception) { null } ?: "application/octet-stream"

  /** For showing only; the copy is stored under its number. */
  private fun nameOf(uri: Uri, type: String, index: Int): String {
    val given = try {
      activity.contentResolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use {
        if (it.moveToFirst()) it.getString(0) else null
      }
    } catch (_: Exception) { null }
    val name = given.orEmpty().substringAfterLast('/').filterNot { it.isISOControl() }.trim().take(200)
    if (name.isNotEmpty()) return name
    val ending = MimeTypeMap.getSingleton().getExtensionFromMimeType(type)
    return "shared-${index + 1}" + if (ending == null) "" else ".$ending"
  }

  /** What other apps shared and the page has not taken yet. */
  @Command
  fun waiting(invoke: Invoke) = worker.execute {
    val items = JSONArray()
    var lost = 0
    for (folder in incoming.listFiles().orEmpty().filter { !it.name.startsWith(PICKED) }) {
      try {
        items.put(JSONObject(File(folder, ITEM).readText()))
      } catch (_: Exception) {
        folder.deleteRecursively()
        lost += 1
      }
    }
    val answer = JSObject()
    answer.put("items", items).put("lost", lost)
    invoke.resolve(answer)
  }

  /** The phone's photo picker: a grid of pictures and videos that only gives away what is chosen. */
  @Command
  fun pick(invoke: Invoke) {
    try {
      val max = invoke.getArgs().getInteger("max", 2).coerceIn(2, MAX_FILES)
      val request = PickVisualMediaRequest.Builder().setMediaType(ActivityResultContracts.PickVisualMedia.ImageAndVideo).build()
      val intent = ActivityResultContracts.PickMultipleVisualMedia(max).createIntent(activity, request)
      // MediaStore.EXTRA_PICK_IMAGES_IN_ORDER: numbers on the pictures. Older pickers ignore it.
      intent.putExtra("android.provider.extra.PICK_IMAGES_IN_ORDER", true)
      startActivityForResult(invoke, intent, "picked")
    } catch (error: Exception) {
      invoke.reject("The photo picker did not open", error)
    }
  }

  @ActivityCallback
  fun picked(invoke: Invoke, result: ActivityResult) {
    val data = result.data
    val several = data?.clipData
    val uris = if (several != null) (0 until several.itemCount).mapNotNull { several.getItemAt(it).uri } else listOfNotNull(data?.data)
    if (result.resultCode != Activity.RESULT_OK || uris.isEmpty()) {
      invoke.resolve()
      return
    }
    worker.execute {
      try { invoke.resolve(stage(PICKED + UUID.randomUUID(), "", "", uris)) }
      catch (error: Exception) { invoke.reject("The pictures could not be read", error) }
    }
  }

  /** The share sheet, for words or for files that src/phone_share.rs wrote into `shared-out`. */
  @Command
  fun open(invoke: Invoke) {
    try {
      val args = invoke.getArgs()
      val files = args.optJSONArray("files") ?: JSONArray()
      val uris = ArrayList<Uri>()
      val types = HashSet<String>()
      for (index in 0 until files.length()) {
        val entry = files.getJSONObject(index)
        val file = File(entry.getString("path")).canonicalFile
        if (!file.path.startsWith("${outgoing.canonicalPath}/")) throw IOException("not a file to share")
        uris.add(FileProvider.getUriForFile(activity, "${activity.packageName}.fileprovider", file))
        types.add(entry.getString("mime").ifEmpty { "application/octet-stream" })
      }
      val send = Intent(if (uris.size > 1) Intent.ACTION_SEND_MULTIPLE else Intent.ACTION_SEND)
      val text = args.getString("text")
      if (text.isNotEmpty()) send.putExtra(Intent.EXTRA_TEXT, text)
      if (uris.isEmpty()) {
        send.type = "text/plain"
      } else {
        send.type = when {
          types.size == 1 -> types.first()
          types.map { it.substringBefore('/') }.distinct().size == 1 -> "${types.first().substringBefore('/')}/*"
          else -> "*/*"
        }
        if (uris.size > 1) send.putParcelableArrayListExtra(Intent.EXTRA_STREAM, uris) else send.putExtra(Intent.EXTRA_STREAM, uris[0])
        // The app that is chosen may read these files and no others.
        send.clipData = ClipData.newRawUri(null, uris[0]).also { clip -> uris.drop(1).forEach { clip.addItem(ClipData.Item(it)) } }
        send.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
      }
      val sheet = Intent.createChooser(send, null)
      sheet.putExtra(Intent.EXTRA_EXCLUDE_COMPONENTS, arrayOf(ComponentName(activity, MainActivity::class.java)))
      activity.startActivity(sheet)
      invoke.resolve()
    } catch (error: Exception) {
      invoke.reject("The share sheet did not open", error)
    }
  }

  private companion object {
    const val TAG = "PhoneShare"
    const val ITEM = "item.json"
    const val PICKED = "picked-"
    const val MAX_FILES = 20
    const val MAX_TEXT = 1_000_000
    /** The most one file in a message may have. */
    const val MAX_BYTES = 1024L * 1024 * 1024
  }
}
