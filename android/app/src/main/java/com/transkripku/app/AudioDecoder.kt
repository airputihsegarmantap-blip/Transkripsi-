package com.transkripku.app

import android.content.Context
import android.media.AudioFormat
import android.media.MediaCodec
import android.media.MediaExtractor
import android.media.MediaFormat
import android.net.Uri
import android.provider.OpenableColumns
import android.util.Base64
import java.io.BufferedOutputStream
import java.io.File
import java.io.FileOutputStream
import java.io.RandomAccessFile
import java.nio.ByteBuffer
import java.nio.ByteOrder

/**
 * Mengubah file audio/video dari HP menjadi potongan WAV 16 kHz mono untuk Whisper.
 *
 * Dekoder Android (MediaExtractor + MediaCodec) membaca MP3, M4A/AAC, OGG/Opus, WAV, FLAC, 3GP,
 * serta audio di dalam video MP4/MKV/WebM. Audio diolah sedikit demi sedikit (streaming) ke file
 * PCM di cache, jadi pemakaian memori tetap kecil berapa pun panjang filenya.
 * Potongan dibuat ±60 detik dan dipotong di bagian yang paling sunyi agar kata tidak terbelah.
 */
object AudioDecoder {
    const val RATE = 16_000
    private const val CHUNK_SEC = 60
    private const val SEARCH_SEC = 4          // cari titik sunyi dalam 4 detik terakhir sebelum batas potongan
    const val MAX_SEC = 2 * 3600              // batas 2 jam (±230 MB PCM sementara di cache)

    class DecodeException(message: String) : Exception(message)

    class Decoded(val name: String, val seconds: Double, val chunks: List<LongArray>)

    private fun pcmFile(context: Context) = File(context.cacheDir, "whisper-audio.pcm")

    fun clear(context: Context) { pcmFile(context).delete() }

    fun displayName(context: Context, uri: Uri): String {
        try {
            context.contentResolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use { c ->
                if (c.moveToFirst()) c.getString(0)?.let { return it }
            }
        } catch (_: Exception) {}
        return uri.lastPathSegment ?: "Audio"
    }

    /** Dekode `uri` → PCM 16-bit 16 kHz mono. `progress(0..100)` dipanggil berkala. */
    fun decode(context: Context, uri: Uri, progress: (Int) -> Unit): Decoded {
        val extractor = MediaExtractor()
        try {
            extractor.setDataSource(context, uri, null)
        } catch (e: Exception) {
            throw DecodeException("File tidak bisa dibaca. Pilih file audio atau video lain.")
        }
        var track = -1
        var format: MediaFormat? = null
        for (i in 0 until extractor.trackCount) {
            val f = extractor.getTrackFormat(i)
            if ((f.getString(MediaFormat.KEY_MIME) ?: "").startsWith("audio/")) { track = i; format = f; break }
        }
        if (track < 0 || format == null) { extractor.release(); throw DecodeException("File ini tidak berisi suara.") }
        extractor.selectTrack(track)
        val mime = format.getString(MediaFormat.KEY_MIME)!!
        val durationUs = if (format.containsKey(MediaFormat.KEY_DURATION)) format.getLong(MediaFormat.KEY_DURATION) else 0L
        if (durationUs > MAX_SEC * 1_000_000L) {
            extractor.release()
            throw DecodeException("File terlalu panjang (maksimal 2 jam). Potong dulu file-nya.")
        }

        val codec = try { MediaCodec.createDecoderByType(mime) } catch (e: Exception) {
            extractor.release(); throw DecodeException("Format audio ini ($mime) tidak didukung HP ini.")
        }
        val out = pcmFile(context)
        val sink = BufferedOutputStream(FileOutputStream(out), 1 shl 16)
        var written = 0L
        try {
            codec.configure(format, null, null, 0)
            codec.start()
            var inRate = format.getInteger(MediaFormat.KEY_SAMPLE_RATE)
            var channels = format.getInteger(MediaFormat.KEY_CHANNEL_COUNT)
            var floatPcm = false
            val resampler = Resampler()
            val info = MediaCodec.BufferInfo()
            var inputDone = false
            var outputDone = false
            var lastPct = -1
            val bytes = ByteArray(2)
            while (!outputDone) {
                if (!inputDone) {
                    val inIndex = codec.dequeueInputBuffer(10_000)
                    if (inIndex >= 0) {
                        val buf = codec.getInputBuffer(inIndex)!!
                        val size = extractor.readSampleData(buf, 0)
                        if (size < 0) {
                            codec.queueInputBuffer(inIndex, 0, 0, 0, MediaCodec.BUFFER_FLAG_END_OF_STREAM)
                            inputDone = true
                        } else {
                            val t = extractor.sampleTime
                            codec.queueInputBuffer(inIndex, 0, size, t, 0)
                            extractor.advance()
                            if (durationUs > 0) {
                                val pct = ((t * 100) / durationUs).toInt().coerceIn(0, 99)
                                if (pct != lastPct) { lastPct = pct; progress(pct) }
                            }
                        }
                    }
                }
                val outIndex = codec.dequeueOutputBuffer(info, 10_000)
                when {
                    outIndex == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED -> {
                        val f = codec.outputFormat
                        inRate = f.getInteger(MediaFormat.KEY_SAMPLE_RATE)
                        channels = f.getInteger(MediaFormat.KEY_CHANNEL_COUNT)
                        floatPcm = f.containsKey(MediaFormat.KEY_PCM_ENCODING) &&
                            f.getInteger(MediaFormat.KEY_PCM_ENCODING) == AudioFormat.ENCODING_PCM_FLOAT
                    }
                    outIndex >= 0 -> {
                        val buf = codec.getOutputBuffer(outIndex)
                        if (buf != null && info.size > 0) {
                            buf.position(info.offset)
                            buf.limit(info.offset + info.size)
                            val b = buf.slice().order(ByteOrder.nativeOrder())
                            resampler.configure(inRate)
                            val ch = channels.coerceAtLeast(1)
                            if (floatPcm) {
                                val fb = b.asFloatBuffer()
                                while (fb.remaining() >= ch) {
                                    var sum = 0f
                                    for (c in 0 until ch) sum += fb.get()
                                    resampler.push(sum / ch * 32767f) { s -> written += writeSample(sink, bytes, s) }
                                }
                            } else {
                                val sb = b.asShortBuffer()
                                while (sb.remaining() >= ch) {
                                    var sum = 0
                                    for (c in 0 until ch) sum += sb.get()
                                    resampler.push(sum.toFloat() / ch) { s -> written += writeSample(sink, bytes, s) }
                                }
                            }
                        }
                        codec.releaseOutputBuffer(outIndex, false)
                        if (info.flags and MediaCodec.BUFFER_FLAG_END_OF_STREAM != 0) outputDone = true
                        if (written > MAX_SEC.toLong() * RATE) throw DecodeException("File terlalu panjang (maksimal 2 jam). Potong dulu file-nya.")
                    }
                }
            }
        } catch (e: DecodeException) {
            throw e
        } catch (e: Exception) {
            throw DecodeException("Gagal membaca suara dari file ini (${e.javaClass.simpleName}).")
        } finally {
            try { sink.close() } catch (_: Exception) {}
            try { codec.stop() } catch (_: Exception) {}
            codec.release()
            extractor.release()
        }
        if (written < RATE / 2) throw DecodeException("Suara di file ini terlalu pendek atau kosong.")
        progress(100)
        return Decoded(displayName(context, uri), written.toDouble() / RATE, splitQuiet(out, written))
    }

    private fun writeSample(sink: BufferedOutputStream, tmp: ByteArray, s: Float): Long {
        val v = s.toInt().coerceIn(-32768, 32767)
        tmp[0] = (v and 0xff).toByte(); tmp[1] = ((v shr 8) and 0xff).toByte()
        sink.write(tmp, 0, 2)
        return 1
    }

    /** Batas potongan ±60 dtk, digeser ke jendela 20 ms paling sunyi dalam 4 dtk sebelumnya. */
    private fun splitQuiet(file: File, total: Long): List<LongArray> {
        val chunks = ArrayList<LongArray>()
        val win = RATE / 50
        RandomAccessFile(file, "r").use { raf ->
            var start = 0L
            while (start < total) {
                var end = start + CHUNK_SEC.toLong() * RATE
                if (end >= total - RATE * 5L) end = total          // sisa < 5 dtk: gabung ke potongan terakhir
                else {
                    val from = end - SEARCH_SEC.toLong() * RATE
                    val n = (end - from).toInt()
                    val buf = ByteArray(n * 2)
                    raf.seek(from * 2); raf.readFully(buf)
                    val sb = ByteBuffer.wrap(buf).order(ByteOrder.LITTLE_ENDIAN).asShortBuffer()
                    var best = end; var bestE = Double.MAX_VALUE
                    var i = 0
                    while (i + win <= n) {
                        var e = 0.0
                        for (j in i until i + win) { val v = sb.get(j).toDouble(); e += v * v }
                        if (e < bestE) { bestE = e; best = from + i + win / 2 }
                        i += win
                    }
                    end = best
                }
                chunks.add(longArrayOf(start, end))
                start = end
            }
        }
        return chunks
    }

    /** Potongan ke-`index` sebagai file WAV utuh dalam base64. */
    fun chunkBase64(context: Context, from: Long, to: Long): String {
        val n = (to - from).toInt()
        val data = ByteArray(44 + n * 2)
        val h = ByteBuffer.wrap(data, 0, 44).order(ByteOrder.LITTLE_ENDIAN)
        h.put("RIFF".toByteArray()).putInt(36 + n * 2).put("WAVE".toByteArray())
        h.put("fmt ".toByteArray()).putInt(16).putShort(1).putShort(1).putInt(RATE).putInt(RATE * 2).putShort(2).putShort(16)
        h.put("data".toByteArray()).putInt(n * 2)
        RandomAccessFile(pcmFile(context), "r").use { it.seek(from * 2); it.readFully(data, 44, n * 2) }
        return Base64.encodeToString(data, Base64.NO_WRAP)
    }

    /**
     * Ubah laju sampel ke 16 kHz: rata-rata kotak sederhana (penyaring anti-aliasing murah) lalu
     * interpolasi linear. Cukup untuk ucapan; Whisper sendiri hanya memakai frekuensi < 8 kHz.
     */
    private class Resampler {
        private var rate = 0
        private var step = 1.0
        private var box = FloatArray(1)
        private var boxSum = 0f
        private var boxPos = 0
        private var index = 0L          // indeks global sampel masukan
        private var nextOut = 0.0       // posisi (dalam sampel masukan) untuk sampel keluaran berikutnya
        private var last = 0f

        fun configure(inRate: Int) {
            if (inRate == rate || inRate <= 0) return
            rate = inRate
            step = inRate.toDouble() / RATE
            box = FloatArray(maxOf(1, step.toInt())); boxSum = 0f; boxPos = 0
            index = 0; nextOut = 0.0
        }

        fun push(x: Float, emit: (Float) -> Unit) {
            boxSum += x - box[boxPos]; box[boxPos] = x; boxPos = (boxPos + 1) % box.size
            val y = boxSum / box.size
            if (index == 0L) { last = y }
            while (nextOut <= index) {
                val frac = (nextOut - (index - 1)).toFloat().coerceIn(0f, 1f)
                emit(last + (y - last) * frac)
                nextOut += step
            }
            last = y
            index++
        }
    }
}
