package es.qvadis.app.ui

import android.os.Handler
import android.os.Looper
import android.view.View
import android.widget.TextView
import android.widget.Toast
import androidx.appcompat.app.AlertDialog
import androidx.appcompat.app.AppCompatActivity
import es.qvadis.app.net.ApiClient
import kotlin.concurrent.thread

/** Actualizacion de la pantalla desde la app: aviso en Inicio, fila en Ajustes, instalar y seguir hasta que vuelve. */
class ScreenUpdate(private val act: AppCompatActivity, private val api: ApiClient) {
    private var banner: TextView? = null
    private var label: TextView? = null
    private var available = false
    private var remote = ""
    private var target = ""        // version que se esta instalando ("" = nada en curso)
    private var deadline = 0L
    private var checking = false
    private val handler = Handler(Looper.getMainLooper())
    private val poll = Runnable { check() }

    fun bind(banner: TextView, row: View, label: TextView) {
        this.banner = banner; this.label = label
        banner.setOnClickListener { offer() }
        row.setOnClickListener { if (available) offer() else { label.text = "Comprobando…"; check() } }
    }

    fun stop() = handler.removeCallbacks(poll)

    fun check() {
        if (checking) return
        checking = true
        thread {
            val r = api.otaCheck()
            act.runOnUiThread {
                checking = false
                if (act.isDestroyed) return@runOnUiThread
                val local = r?.optString("local").orEmpty()
                if (target.isNotEmpty()) { follow(local); return@runOnUiThread }
                available = r?.optBoolean("available", false) == true
                remote = r?.optString("remote").orEmpty()
                label?.text = when {
                    r == null -> "Sin respuesta de la pantalla"
                    r.optBoolean("disabled", false) -> "Desactivada en la pantalla"
                    available -> "Disponible: $remote (tiene $local)"
                    r.optBoolean("ok", false) && remote != "?" -> "Al día ($local)"
                    else -> "No se pudo comprobar"
                }
                banner?.text = "Actualización de la pantalla disponible: $remote. Toca para instalar."
                banner?.visibility = if (available) View.VISIBLE else View.GONE
            }
        }
    }

    private fun follow(local: String) {
        if (local == target) {
            target = ""; label?.text = "Pantalla actualizada ($local)"
            Toast.makeText(act, "Pantalla actualizada", Toast.LENGTH_LONG).show()
        } else if (System.currentTimeMillis() > deadline) {
            target = ""; label?.text = "No se ha confirmado la actualización: revísala en la pantalla"
        } else { stop(); handler.postDelayed(poll, 20_000) }
    }

    private fun offer() {
        if (target.isNotEmpty()) return
        val version = remote
        AlertDialog.Builder(act)
            .setTitle("Instalar $version")
            .setMessage("La pantalla se reiniciará y el portero no funcionará durante unos minutos.")
            .setPositiveButton("Instalar") { _, _ ->
                act.withDeviceAuth("Actualizar la pantalla", "Confirma tu identidad", "¿Instalar $version?", "Instalar", onOk = { install(version) })
            }
            .setNegativeButton(android.R.string.cancel, null)
            .show()
    }

    private fun install(version: String) {
        thread {
            val r = api.otaUpdate()
            act.runOnUiThread {
                if (r?.optBoolean("ok", false) == true) {
                    target = version; deadline = System.currentTimeMillis() + 15 * 60_000L
                    available = false; banner?.visibility = View.GONE
                    label?.text = "Actualizando… puede tardar unos minutos"
                    stop(); handler.postDelayed(poll, 60_000)
                } else {
                    val msg = if (r?.optBoolean("busy", false) == true) "La pantalla está ocupada; prueba en unos minutos"
                              else "No se pudo iniciar la actualización"
                    Toast.makeText(act, msg, Toast.LENGTH_LONG).show()
                }
            }
        }
    }
}
