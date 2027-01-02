use serde::Serialize;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OcrWordSpan {
    pub text: String,
    pub bbox: [f64; 4],
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OcrImageResponse {
    pub engine: String,
    pub engine_version: String,
    pub width: u32,
    pub height: u32,
    pub text: String,
    pub words: Vec<OcrWordSpan>,
}

fn clamp01(val: f64) -> f64 {
    if !val.is_finite() {
        return 0.0;
    }
    val.clamp(0.0, 1.0)
}

#[cfg(target_os = "windows")]
fn recognize_image_windows(image_bytes: &[u8]) -> Result<OcrImageResponse, String> {
    use windows::core::h;
    use windows::Globalization::Language;
    use windows::Graphics::Imaging::{BitmapDecoder, BitmapPixelFormat, SoftwareBitmap};
    use windows::Media::Ocr::OcrEngine;
    use windows::Storage::Streams::{DataWriter, InMemoryRandomAccessStream};

    if image_bytes.is_empty() {
        return Err("OCR_EMPTY_IMAGE: image bytes are empty".to_string());
    }

    let stream = InMemoryRandomAccessStream::new()
        .map_err(|e| format!("OCR_STREAM_INIT_FAILED: {e}"))?;
    let writer = DataWriter::CreateDataWriter(&stream)
        .map_err(|e| format!("OCR_WRITER_INIT_FAILED: {e}"))?;
    writer
        .WriteBytes(image_bytes)
        .map_err(|e| format!("OCR_WRITE_BYTES_FAILED: {e}"))?;
    writer
        .StoreAsync()
        .map_err(|e| format!("OCR_STORE_ASYNC_FAILED: {e}"))?
        .join()
        .map_err(|e| format!("OCR_STORE_JOIN_FAILED: {e}"))?;
    writer
        .FlushAsync()
        .map_err(|e| format!("OCR_FLUSH_ASYNC_FAILED: {e}"))?
        .join()
        .map_err(|e| format!("OCR_FLUSH_JOIN_FAILED: {e}"))?;
    let _ = writer.DetachStream();
    stream
        .Seek(0)
        .map_err(|e| format!("OCR_STREAM_SEEK_FAILED: {e}"))?;

    let decoder = BitmapDecoder::CreateAsync(&stream)
        .map_err(|e| format!("OCR_DECODE_ASYNC_FAILED: {e}"))?
        .join()
        .map_err(|e| format!("OCR_DECODE_FAILED: {e}"))?;

    let width = decoder
        .PixelWidth()
        .map_err(|e| format!("OCR_WIDTH_FAILED: {e}"))?;
    let height = decoder
        .PixelHeight()
        .map_err(|e| format!("OCR_HEIGHT_FAILED: {e}"))?;
    if width == 0 || height == 0 {
        return Err("OCR_INVALID_DIMENSIONS: image dimensions must be positive".to_string());
    }

    let raw_bitmap = decoder
        .GetSoftwareBitmapAsync()
        .map_err(|e| format!("OCR_BITMAP_ASYNC_FAILED: {e}"))?
        .join()
        .map_err(|e| format!("OCR_BITMAP_FAILED: {e}"))?;

    let pixel_format = raw_bitmap
        .BitmapPixelFormat()
        .map_err(|e| format!("OCR_PIXEL_FORMAT_FAILED: {e}"))?;
    let bitmap = if pixel_format == BitmapPixelFormat::Bgra8 {
        raw_bitmap
    } else {
        SoftwareBitmap::Convert(&raw_bitmap, BitmapPixelFormat::Bgra8)
            .map_err(|e| format!("OCR_BITMAP_CONVERT_FAILED: {e}"))?
    };

    let engine = OcrEngine::TryCreateFromUserProfileLanguages()
        .or_else(|_| {
            let lang = Language::CreateLanguage(h!("en-US"))?;
            OcrEngine::TryCreateFromLanguage(&lang)
        })
        .map_err(|e| format!("OCR_ENGINE_UNAVAILABLE: {e}"))?;

    let lang_tag = engine
        .RecognizerLanguage()
        .and_then(|l| l.LanguageTag())
        .map(|s| s.to_string())
        .unwrap_or_else(|_| "unknown".to_string());

    let result = engine
        .RecognizeAsync(&bitmap)
        .map_err(|e| format!("OCR_RECOGNIZE_ASYNC_FAILED: {e}"))?
        .join()
        .map_err(|e| format!("OCR_RECOGNIZE_FAILED: {e}"))?;

    let w_f = width as f64;
    let h_f = height as f64;
    let mut lines_out: Vec<String> = Vec::new();
    let mut words_out: Vec<OcrWordSpan> = Vec::new();

    if let Ok(lines) = result.Lines() {
        let line_count = lines.Size().unwrap_or(0);
        for li in 0..line_count {
            let Ok(line) = lines.GetAt(li) else {
                continue;
            };
            let mut line_words: Vec<String> = Vec::new();
            if let Ok(words) = line.Words() {
                let word_count = words.Size().unwrap_or(0);
                for wi in 0..word_count {
                    let Ok(word) = words.GetAt(wi) else {
                        continue;
                    };
                    let text = word
                        .Text()
                        .map(|t| t.to_string())
                        .unwrap_or_default()
                        .trim()
                        .to_string();
                    if text.is_empty() {
                        continue;
                    }
                    let rect = word
                        .BoundingRect()
                        .map_err(|e| format!("OCR_WORD_RECT_FAILED: {e}"))?;
                    let x0 = clamp01(rect.X as f64 / w_f);
                    let y0 = clamp01(rect.Y as f64 / h_f);
                    let x1 = clamp01((rect.X as f64 + rect.Width as f64) / w_f);
                    let y1 = clamp01((rect.Y as f64 + rect.Height as f64) / h_f);
                    words_out.push(OcrWordSpan {
                        text: text.clone(),
                        bbox: [x0, y0, x1.max(x0), y1.max(y0)],
                    });
                    line_words.push(text);
                }
            }
            if !line_words.is_empty() {
                lines_out.push(line_words.join(" "));
            }
        }
    }

    let text = if lines_out.is_empty() {
        result
            .Text()
            .map(|t| t.to_string())
            .unwrap_or_default()
            .trim()
            .to_string()
    } else {
        lines_out.join("\n")
    };

    Ok(OcrImageResponse {
        engine: "windows_media_ocr".to_string(),
        engine_version: format!("Windows.Media.Ocr ({lang_tag})"),
        width,
        height,
        text,
        words: words_out,
    })
}

#[cfg(not(target_os = "windows"))]
fn recognize_image_windows(_image_bytes: &[u8]) -> Result<OcrImageResponse, String> {
    Err("WINDOWS_MEDIA_OCR_UNSUPPORTED_OS: native Windows.Media.Ocr requires Windows".to_string())
}

#[tauri::command]
pub async fn ocr_recognize_image(image_bytes: Vec<u8>) -> Result<OcrImageResponse, String> {
    tauri::async_runtime::spawn_blocking(move || recognize_image_windows(&image_bytes))
        .await
        .map_err(|e| format!("OCR_TASK_JOIN_FAILED: {e}"))?
}

#[cfg(test)]
mod tests {
    use super::*;

    fn crc32(data: &[u8]) -> u32 {
        let mut crc: u32 = 0xffff_ffff;
        for &b in data {
            crc ^= b as u32;
            for _ in 0..8 {
                if (crc & 1) != 0 {
                    crc = (crc >> 1) ^ 0xedb8_8320;
                } else {
                    crc >>= 1;
                }
            }
        }
        !crc
    }

    fn adler32(data: &[u8]) -> u32 {
        let mut s1: u32 = 1;
        let mut s2: u32 = 0;
        for &b in data {
            s1 = (s1 + b as u32) % 65_521;
            s2 = (s2 + s1) % 65_521;
        }
        (s2 << 16) | s1
    }

    fn push_png_chunk(out: &mut Vec<u8>, chunk_type: &[u8; 4], data: &[u8]) {
        out.extend_from_slice(&(data.len() as u32).to_be_bytes());
        out.extend_from_slice(chunk_type);
        out.extend_from_slice(data);
        let mut crc_buf = Vec::with_capacity(4 + data.len());
        crc_buf.extend_from_slice(chunk_type);
        crc_buf.extend_from_slice(data);
        out.extend_from_slice(&crc32(&crc_buf).to_be_bytes());
    }

    fn make_solid_white_png(width: u32, height: u32) -> Vec<u8> {
        let mut raw = Vec::with_capacity(((width * 4) + 1) as usize * height as usize);
        for _ in 0..height {
            raw.push(0); // filter type None
            raw.extend(std::iter::repeat_n(255u8, (width * 4) as usize));
        }
        // Uncompressed zlib stream (single stored block <= 65535 bytes)
        assert!(raw.len() <= 65_535);
        let len = raw.len() as u16;
        let mut zlib = Vec::with_capacity(raw.len() + 11);
        zlib.push(0x78);
        zlib.push(0x01);
        zlib.push(0x01); // BFINAL=1, BTYPE=00 (stored)
        zlib.extend_from_slice(&len.to_le_bytes());
        zlib.extend_from_slice(&(!len).to_le_bytes());
        zlib.extend_from_slice(&raw);
        zlib.extend_from_slice(&adler32(&raw).to_be_bytes());

        let mut png = Vec::new();
        png.extend_from_slice(&[0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a]);
        let mut ihdr = Vec::with_capacity(13);
        ihdr.extend_from_slice(&width.to_be_bytes());
        ihdr.extend_from_slice(&height.to_be_bytes());
        ihdr.push(8); // bit depth
        ihdr.push(6); // RGBA
        ihdr.push(0);
        ihdr.push(0);
        ihdr.push(0);
        push_png_chunk(&mut png, b"IHDR", &ihdr);
        push_png_chunk(&mut png, b"IDAT", &zlib);
        push_png_chunk(&mut png, b"IEND", &[]);
        png
    }

    #[test]
    fn rejects_empty_and_corrupt_image_bytes() {
        assert!(recognize_image_windows(&[]).is_err());
        assert!(recognize_image_windows(b"not-a-valid-png").is_err());
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn decodes_and_runs_windows_media_ocr_on_white_png() {
        let png = make_solid_white_png(64, 64);
        let res = recognize_image_windows(&png).expect("Windows.Media.Ocr should succeed on 64x64 PNG");
        assert_eq!(res.engine, "windows_media_ocr");
        assert!(res.engine_version.starts_with("Windows.Media.Ocr ("));
        assert_eq!(res.width, 64);
        assert_eq!(res.height, 64);
    }
}
