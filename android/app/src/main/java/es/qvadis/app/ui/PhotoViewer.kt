package es.qvadis.app.ui

import android.app.Dialog
import android.content.ClipData
import android.content.ContentValues
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.Color
import android.os.Build
import android.os.Environment
import android.provider.MediaStore
import android.view.Gravity
import android.widget.Button
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.Toast
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.FileProvider
import es.qvadis.app.net.ApiClient
import java.io.File
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import kotlin.concurrent.thread

/**
 * Foto a pantalla completa con zoom, y botones para guardarla o compartirla.
 * Hay que crearlo como campo de la Activity (registra el selector de destino antes de que arranque).
 */
class PhotoViewer(private val act: AppCompatActivity) {
    private var pending: ByteArray? = null
    // Antes de Android 10 no se puede escribir en la galeria sin permiso: se pregunta donde guardar
    private val createDoc = act.registerForActivityResult(ActivityResultContracts.CreateDocument("image/jpeg")) { uri ->
        val data = pending; pending = null
        if (uri != null && data != null) {
            val ok = runCatching { act.contentResolver.openOutputStream(uri)!!.use { it.write(data) } }.isSuccess
            toast(if (ok) "Foto guardada" else "No se pudo guardar")
        }
    }

    fun show(api: ApiClient, bmp: Bitmap, url: String, ts: Long) {
        val name = "umbral_" + SimpleDateFormat("yyyyMMdd_HHmmss", Locale.US).format(Date(ts)) + ".jpg"
        val dialog = Dialog(act, android.R.style.Theme_Black_NoTitleBar_Fullscreen)
        val image = ZoomImageView(act) { dialog.dismiss() }.apply { setImageBitmap(bmp) }
        val bar = LinearLayout(act).apply { gravity = Gravity.CENTER; setPadding(24, 24, 24, 48) }
        fun button(text: String, action: (ByteArray) -> Unit) = Button(act).apply {
            this.text = text; setTextColor(Color.WHITE); setBackgroundColor(Color.argb(170, 40, 40, 40))
            setOnClickListener {
                thread {
                    val data = api.bytes(url)
                    act.runOnUiThread { if (data == null) toast("No se pudo descargar la foto") else action(data) }
                }
            }
        }.also { bar.addView(it, LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f).apply { marginStart = 12; marginEnd = 12 }) }
        button("Guardar") { save(name, it) }
        button("Compartir") { share(name, it) }
        dialog.setContentView(FrameLayout(act).apply {
            addView(image, FrameLayout.LayoutParams(FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT))
            addView(bar, FrameLayout.LayoutParams(FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.WRAP_CONTENT, Gravity.BOTTOM))
        })
        dialog.show()
    }

    private fun save(name: String, data: ByteArray) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) { pending = data; createDoc.launch(name); return }
        val values = ContentValues().apply {
            put(MediaStore.Images.Media.DISPLAY_NAME, name)
            put(MediaStore.Images.Media.MIME_TYPE, "image/jpeg")
            put(MediaStore.Images.Media.RELATIVE_PATH, Environment.DIRECTORY_PICTURES + "/UMBRAL")
        }
        val ok = runCatching {
            val uri = act.contentResolver.insert(MediaStore.Images.Media.EXTERNAL_CONTENT_URI, values)!!
            act.contentResolver.openOutputStream(uri)!!.use { it.write(data) }
        }.isSuccess
        toast(if (ok) "Foto guardada en la galería" else "No se pudo guardar")
    }

    private fun share(name: String, data: ByteArray) {
        runCatching {
            val dir = File(act.cacheDir, "compartir").apply { mkdirs() }
            dir.listFiles()?.forEach { it.delete() }   // solo la que se comparte ahora
            val file = File(dir, name).apply { writeBytes(data) }
            val uri = FileProvider.getUriForFile(act, act.packageName + ".fotos", file)
            val send = Intent(Intent.ACTION_SEND).setType("image/jpeg").putExtra(Intent.EXTRA_STREAM, uri)
                .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            send.clipData = ClipData.newRawUri(name, uri)
            act.startActivity(Intent.createChooser(send, "Compartir foto"))
        }.onFailure { toast("No se pudo compartir") }
    }

    private fun toast(t: String) = Toast.makeText(act, t, Toast.LENGTH_SHORT).show()
}
