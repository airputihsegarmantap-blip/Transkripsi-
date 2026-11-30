package com.transkripku.app

import android.Manifest
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import androidx.work.Constraints
import androidx.work.ExistingPeriodicWorkPolicy
import androidx.work.NetworkType
import androidx.work.PeriodicWorkRequest
import androidx.work.WorkManager
import androidx.work.Worker
import androidx.work.WorkerParameters
import org.json.JSONArray
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL
import java.util.Locale
import java.util.concurrent.TimeUnit

/**
 * Notifikasi SiLengkap, dicek di latar belakang oleh WorkManager (paling cepat setiap 15 menit —
 * batas Android; saat HP hemat daya/Doze bisa lebih lambat). Tidak perlu server push:
 *  - Berita besar: headline Berita Utama yang diliput ≥ N media kredibel (terverifikasi) dan belum pernah
 *    diberitahukan. Data dari Rheus Cloud (CDN) yang diperbarui ±30 menit.
 *  - Bitcoin: harga (CoinGecko) bergerak ≥ X% dibanding harga acuan. Acuan diperbarui setiap kali
 *    notifikasi terkirim, atau setelah 24 jam, sehingga artinya "bergerak ≥ X% dalam ±24 jam".
 */
class AlertWorker(context: Context, params: WorkerParameters) : Worker(context, params) {

    companion object {
        private const val PREFS = "alerts"
        private const val CHANNEL = "silengkap-alerts"
        private const val WORK = "silengkap-alerts"
        const val EXTRA_ROUTE = "route"

        /** Simpan pengaturan dari aplikasi (JSON) lalu jadwalkan/hentikan pengecekan. */
        fun configure(context: Context, json: String) {
            val o = JSONObject(json)
            val p = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
            val wasNews = p.getBoolean("news", false)
            val oldThreshold = p.getFloat("btcPct", 0f)
            val e = p.edit()
                .putBoolean("news", o.optBoolean("news"))
                .putBoolean("btc", o.optBoolean("btc"))
                .putFloat("btcPct", o.optDouble("btcPct", 5.0).toFloat())
                .putInt("minSources", o.optInt("minSources", 3))
                .putString("cloud", (o.optJSONArray("cloud") ?: JSONArray()).toString())
            // Baru dinyalakan: berita yang sudah ada tidak dikirim sekaligus; acuan harga BTC diulang.
            if (o.optBoolean("news") && !wasNews) e.putBoolean("newsPrimed", false)
            if (o.optDouble("btcPct", 5.0).toFloat() != oldThreshold) e.remove("btcBase")
            e.apply()
            val wm = WorkManager.getInstance(context)
            if (o.optBoolean("news") || o.optBoolean("btc")) {
                val req = PeriodicWorkRequest.Builder(AlertWorker::class.java, 15, TimeUnit.MINUTES)
                    .setConstraints(Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build())
                    .build()
                wm.enqueueUniquePeriodicWork(WORK, ExistingPeriodicWorkPolicy.UPDATE, req)
            } else {
                wm.cancelUniqueWork(WORK)
            }
        }

        private fun get(url: String): String {
            val c = URL(url).openConnection() as HttpURLConnection
            c.connectTimeout = 8000; c.readTimeout = 15000
            c.setRequestProperty("User-Agent", "SiLengkap/2.1 (Android)")
            try {
                if (c.responseCode != 200) throw RuntimeException("HTTP ${c.responseCode}")
                return c.inputStream.bufferedReader().use { it.readText() }
            } finally { c.disconnect() }
        }
    }

    private val prefs = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)

    override fun doWork(): Result {
        if (prefs.getBoolean("news", false)) try { checkNews() } catch (_: Exception) {}
        if (prefs.getBoolean("btc", false)) try { checkBtc() } catch (_: Exception) {}
        return Result.success()
    }

    private fun checkNews() {
        val bases = JSONArray(prefs.getString("cloud", "[]"))
        var data: JSONObject? = null
        for (i in 0 until bases.length()) {
            try { data = JSONObject(get(bases.getString(i) + "utama.json?t=" + System.currentTimeMillis() / 600_000)); break } catch (_: Exception) {}
        }
        val d = data ?: return
        val minSources = prefs.getInt("minSources", 3)
        val now = System.currentTimeMillis() / 1000.0
        val seen = LinkedHashSet((prefs.getString("seen", "") ?: "").split("\n").filter { it.isNotEmpty() })
        val primed = prefs.getBoolean("newsPrimed", false)
        val fresh = ArrayList<JSONObject>()
        val sections = d.optJSONObject("sections") ?: return
        for (name in listOf("nasional", "internasional")) {
            val hot = sections.optJSONObject(name)?.optJSONArray("hot") ?: continue
            for (i in 0 until hot.length()) {
                val s = hot.getJSONObject(i)
                val key = s.optString("link").hashCode().toString()
                val strong = s.optBoolean("verified") && (s.optJSONArray("credibleSources")?.length() ?: 0) >= minSources
                if (strong && now - s.optDouble("ts", 0.0) < 6 * 3600 && key !in seen) { fresh.add(s); seen.add(key) }
            }
        }
        if (primed) fresh.take(2).forEachIndexed { i, s ->
            val n = s.optJSONArray("credibleSources")?.length() ?: 0
            notify(100 + i, s.optString("title"), "Terverifikasi $n media kredibel · ${s.optString("source")}",
                "read|" + s.optString("link") + "|" + s.optString("title"))
        }
        prefs.edit().putString("seen", seen.toList().takeLast(300).joinToString("\n")).putBoolean("newsPrimed", true).apply()
    }

    private fun checkBtc() {
        val j = JSONObject(get("https://api.coingecko.com/api/v3/simple/price?ids=bitcoin&vs_currencies=usd,idr")).getJSONObject("bitcoin")
        val usd = j.getDouble("usd")
        val now = System.currentTimeMillis()
        val base = prefs.getFloat("btcBase", 0f).toDouble()
        val baseAt = prefs.getLong("btcBaseAt", 0L)
        if (base <= 0 || now - baseAt > 24 * 3600_000L) {
            prefs.edit().putFloat("btcBase", usd.toFloat()).putLong("btcBaseAt", now).apply(); return
        }
        val pct = (usd / base - 1) * 100
        if (kotlin.math.abs(pct) < prefs.getFloat("btcPct", 5f)) return
        val idr = j.optDouble("idr", 0.0)
        val fmt = { x: Double -> String.format(Locale("in", "ID"), "%,.0f", x) }
        notify(200, "Bitcoin ${if (pct > 0) "naik" else "turun"} ${String.format(Locale("in", "ID"), "%.1f", kotlin.math.abs(pct))}%",
            "Sekarang US$${fmt(usd)}${if (idr > 0) " (≈ Rp${fmt(idr)})" else ""} · dari US$${fmt(base)}. Bukan saran keuangan.", "#/btc")
        prefs.edit().putFloat("btcBase", usd.toFloat()).putLong("btcBaseAt", now).apply()
    }

    private fun notify(id: Int, title: String, text: String, route: String) {
        val ctx = applicationContext
        if (Build.VERSION.SDK_INT >= 33 && ctx.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) return
        val nm = ctx.getSystemService(NotificationManager::class.java) ?: return
        if (Build.VERSION.SDK_INT >= 26) {
            nm.createNotificationChannel(NotificationChannel(CHANNEL, "Berita besar & Bitcoin", NotificationManager.IMPORTANCE_DEFAULT))
        }
        val open = Intent(ctx, MainActivity::class.java).putExtra(EXTRA_ROUTE, route)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP)
        val pi = PendingIntent.getActivity(ctx, id, open, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
        @Suppress("DEPRECATION")
        val b = if (Build.VERSION.SDK_INT >= 26) android.app.Notification.Builder(ctx, CHANNEL) else android.app.Notification.Builder(ctx)
        val n = b.setSmallIcon(R.drawable.ic_stat_notify)
            .setContentTitle(title)
            .setContentText(text)
            .setStyle(android.app.Notification.BigTextStyle().bigText(text))
            .setContentIntent(pi)
            .setAutoCancel(true)
            .build()
        nm.notify(id, n)
    }
}
