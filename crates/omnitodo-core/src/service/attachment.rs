use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

static MANAGED_WRITE_LOCK: OnceLock<tokio::sync::Mutex<()>> = OnceLock::new();

fn managed_write_lock() -> &'static tokio::sync::Mutex<()> {
    MANAGED_WRITE_LOCK.get_or_init(|| tokio::sync::Mutex::new(()))
}

use serde_json::json;
use sha2::{Digest, Sha256};

use crate::clock::now_ms;
use crate::domain::*;
use crate::error::{CoreError, Result};
use crate::service::{Core, ATTACHMENT_COLS};

/// Default maximum size for `blob`-stored attachments (design §5.6 / §18).
pub const BLOB_MAX_BYTES: usize = 8 * 1024 * 1024;
/// In-app raster previews stay bounded so a large attachment cannot be copied
/// wholesale into the webview.
pub const PREVIEW_MAX_BYTES: i64 = 20 * 1024 * 1024;

impl Core {
    /// Compatibility entry for callers that still provide raw bytes. The bytes
    /// are staged to disk and stored managed; new blob rows are never created.
    pub async fn add_blob(
        &self,
        task_id: &Id,
        file_name: &str,
        bytes: &[u8],
        _mime_type: Option<String>,
    ) -> Result<AttachmentDto> {
        if bytes.len() > BLOB_MAX_BYTES {
            return Err(CoreError::Validation(format!(
                "file exceeds blob limit of {BLOB_MAX_BYTES} bytes; use managed storage"
            )));
        }
        let dir = std::env::temp_dir().join(format!("omnitodo-upload-{}", uuid::Uuid::new_v4().simple()));
        let staged = (|| -> Result<PathBuf> {
            std::fs::create_dir_all(&dir)?;
            let path = dir.join(open_file_name(file_name));
            let tmp = dir.join(format!(".{}.tmp", uuid::Uuid::new_v4().simple()));
            let mut file = std::fs::OpenOptions::new().write(true).create_new(true).open(&tmp)?;
            file.write_all(bytes)?;
            file.sync_all()?;
            drop(file);
            std::fs::rename(&tmp, &path)?;
            Ok(path)
        })();
        let result = match staged {
            Ok(path) => self.add_managed(task_id, &path).await,
            Err(err) => {
                remove_private_dir(&dir);
                Err(err)
            }
        };
        remove_private_dir(&dir);
        result
    }

    /// Compatibility entry for the old blob command. It writes managed storage
    /// only; no new bytes enter `attachments.data`.
    pub async fn add_blob_from_path(
        &self,
        task_id: &Id,
        path: &Path,
        _mime_type: Option<String>,
    ) -> Result<AttachmentDto> {
        self.add_managed(task_id, path).await
    }

    /// Copy a file into the content-addressed managed store (`storage_kind='managed'`).
    pub async fn add_managed(&self, task_id: &Id, src: &Path) -> Result<AttachmentDto> {
        self.ensure_live_task(task_id).await?;
        let _write_guard = managed_write_lock().lock().await;
        let stored = store_managed(src, &self.attachments_root)?;
        let id = Self::new_id();
        let ts = now_ms();
        let mut tx = match self.pool.begin().await {
            Ok(tx) => tx,
            Err(err) => {
                if stored.owns_file {
                    self.cleanup_unreferenced(&stored.rel_path).await;
                }
                return Err(err.into());
            }
        };
        let insert_result = sqlx::query(
            "INSERT INTO attachments (id, task_id, file_name, storage_kind, rel_path, data, \
             mime_type, size_bytes, sha256, created_at, updated_at, version, device_id) \
             VALUES (?, ?, ?, 'managed', ?, NULL, NULL, ?, ?, ?, ?, 1, ?)",
        )
        .bind(&id)
        .bind(task_id)
        .bind(&stored.file_name)
        .bind(&stored.rel_path)
        .bind(stored.size_bytes)
        .bind(&stored.sha256)
        .bind(ts)
        .bind(ts)
        .bind(&self.device_id)
        .execute(&mut *tx)
        .await;
        if let Err(err) = insert_result {
            drop(tx);
            if stored.owns_file {
                self.cleanup_unreferenced(&stored.rel_path).await;
            }
            return Err(err.into());
        }
        let log_result = sqlx::query(
            "INSERT INTO op_log (entity_type, entity_id, op, payload, ts, device_id) \
             VALUES (?, ?, ?, ?, ?, ?)",
        )
        .bind("attachment")
        .bind(&id)
        .bind("insert")
        .bind(json!({ "task": task_id, "kind": "managed" }).to_string())
        .bind(ts)
        .bind(&self.device_id)
        .execute(&mut *tx)
        .await;
        if let Err(err) = log_result {
            drop(tx);
            if stored.owns_file {
                self.cleanup_unreferenced(&stored.rel_path).await;
            }
            return Err(err.into());
        }
        if let Err(err) = tx.commit().await {
            if stored.owns_file {
                self.cleanup_unreferenced(&stored.rel_path).await;
            }
            return Err(err.into());
        }
        self.get_attachment(&id).await
    }

    pub async fn get_attachment(&self, id: &Id) -> Result<AttachmentDto> {
        let row: Option<Attachment> = sqlx::query_as(&format!(
            "SELECT {ATTACHMENT_COLS} FROM attachments WHERE id = ? AND deleted_at IS NULL"
        ))
        .bind(id)
        .fetch_optional(&self.pool)
        .await?;
        let a = row.ok_or_else(|| CoreError::NotFound(format!("attachment {id}")))?;
        Ok(AttachmentDto::from_attachment(&a))
    }

    pub async fn list_attachments(&self, task_id: &Id) -> Result<Vec<AttachmentDto>> {
        let rows: Vec<Attachment> = sqlx::query_as(&format!(
            "SELECT {ATTACHMENT_COLS} FROM attachments WHERE task_id = ? AND deleted_at IS NULL \
             ORDER BY created_at"
        ))
        .bind(task_id)
        .fetch_all(&self.pool)
        .await?;
        Ok(rows.iter().map(AttachmentDto::from_attachment).collect())
    }

    /// Read the bytes of an attachment (blob from DB, managed from disk).
    pub async fn attachment_data(&self, id: &Id) -> Result<Vec<u8>> {
        let row: Option<(String, Option<String>, Option<Vec<u8>>)> =
            sqlx::query_as("SELECT storage_kind, rel_path, data FROM attachments WHERE id = ? AND deleted_at IS NULL")
                .bind(id)
                .fetch_optional(&self.pool)
                .await?;
        let (kind, rel, data) = row.ok_or_else(|| CoreError::NotFound(format!("attachment {id}")))?;
        match StorageKind::parse(&kind) {
            Some(StorageKind::Blob) => data.ok_or_else(|| CoreError::NotFound("blob data".into())),
            Some(StorageKind::Managed) => {
                let rel = rel.ok_or_else(|| CoreError::AttachmentMissing(id.clone()))?;
                let path = safe_managed_path(&self.attachments_root, &rel)?;
                if !path.is_file() {
                    return Err(CoreError::AttachmentMissing(path.display().to_string()));
                }
                Ok(std::fs::read(path)?)
            }
            None => Err(CoreError::Unsupported(format!("storage_kind {kind}"))),
        }
    }

    /// Bytes for an in-app raster preview, or a typed reason the UI should not
    /// render the attachment itself.
    pub async fn attachment_preview(&self, id: &Id) -> Result<AttachmentPreview> {
        let dto = self.get_attachment(id).await?;
        if !is_raster_preview(&dto.file_name, dto.mime_type.as_deref()) {
            return Ok(AttachmentPreview::not_image());
        }
        if dto.size_bytes > PREVIEW_MAX_BYTES {
            return Ok(AttachmentPreview::too_large());
        }
        match self.attachment_data(id).await {
            Ok(data) => Ok(AttachmentPreview { data: Some(data), reason: None }),
            Err(CoreError::NotFound(_)) | Err(CoreError::AttachmentMissing(_)) => {
                Ok(AttachmentPreview::missing())
            }
            Err(err) => Err(err),
        }
    }

    /// A private copy with the original extension, suitable for the OS opener.
    /// The returned path is never the content-addressed original.
    pub async fn attachment_open_path(&self, id: &Id) -> Result<PathBuf> {
        let dto = self.get_attachment(id).await?;
        let bytes = match dto.storage_kind {
            StorageKind::Blob => Some(self.attachment_data(id).await?),
            StorageKind::Managed => None,
        };
        let dir = std::env::temp_dir().join(format!("omnitodo-open-{}", uuid::Uuid::new_v4().simple()));
        match write_open_copy(&self.attachments_root, &dto, bytes.as_deref(), &dir) {
            Ok(path) => Ok(path),
            Err(err) => {
                remove_private_dir(&dir);
                Err(err)
            }
        }
    }

    pub async fn remove_attachment(&self, id: &Id) -> Result<()> {
        self.get_attachment(id).await?;
        let ts = now_ms();
        sqlx::query("UPDATE attachments SET deleted_at = ?, updated_at = ?, version = version + 1 WHERE id = ?")
            .bind(ts)
            .bind(ts)
            .bind(id)
            .execute(&self.pool)
            .await?;
        self.op_log("attachment", id, "delete", json!({})).await?;
        Ok(())
    }

    /// Managed files whose backing file has disappeared from disk.
    pub async fn check_missing(&self, task_id: &Id) -> Result<Vec<Id>> {
        let rows: Vec<(String, Option<String>)> = sqlx::query_as(
            "SELECT id, rel_path FROM attachments WHERE task_id = ? AND deleted_at IS NULL AND storage_kind = 'managed'",
        )
        .bind(task_id)
        .fetch_all(&self.pool)
        .await?;
        let mut missing = Vec::new();
        for (id, rel) in rows {
            let ok = rel
                .as_deref()
                .and_then(|r| safe_managed_path(&self.attachments_root, r).ok())
                .is_some_and(|path| path.is_file());
            if !ok {
                missing.push(id);
            }
        }
        Ok(missing)
    }

    /// Delete managed files that no live attachment row references.
    pub async fn gc_attachments(&self) -> Result<usize> {
        let _write_guard = managed_write_lock().lock().await;
        let rows: Vec<(String, Option<String>)> = sqlx::query_as(
            "SELECT id, rel_path FROM attachments WHERE storage_kind = 'managed' AND rel_path IS NOT NULL",
        )
        .fetch_all(&self.pool)
        .await?;
        let mut removed = 0;
        for (id, rel) in rows {
            let Some(rel) = rel else { continue };
            let live: (i64,) = sqlx::query_as(
                "SELECT COUNT(*) FROM attachments WHERE rel_path = ? AND deleted_at IS NULL",
            )
            .bind(&rel)
            .fetch_one(&self.pool)
            .await?;
            if live.0 == 0 {
                if let Ok(path) = safe_managed_path(&self.attachments_root, &rel) {
                    if path.is_file() {
                        std::fs::remove_file(&path)?;
                        removed += 1;
                    }
                }
                let _ = id;
            }
        }
        Ok(removed)
    }

    async fn cleanup_unreferenced(&self, rel: &str) {
        // `fetch_one` yields `Result<(i64,)>`; `.ok()` is a real count, not
        // `Option<Option<_>>`. A failed count is inconclusive, so the shared
        // content file is left in place.
        let live = sqlx::query_as(
            "SELECT COUNT(*) FROM attachments WHERE rel_path = ? AND deleted_at IS NULL",
        )
        .bind(rel)
        .fetch_one(&self.pool)
        .await
        .ok();
        if live.is_some_and(|count: (i64,)| count.0 == 0) {
            cleanup_unreferenced(&self.attachments_root, rel);
        }
    }

    async fn ensure_live_task(&self, task_id: &Id) -> Result<()> {
        let row: Option<(String,)> =
            sqlx::query_as("SELECT id FROM tasks WHERE id = ? AND deleted_at IS NULL")
                .bind(task_id)
                .fetch_optional(&self.pool)
                .await?;
        row.map(|_| ())
            .ok_or_else(|| CoreError::NotFound(format!("task {task_id}")))
    }
}

struct HashingWriter<'a> {
    file: &'a mut std::fs::File,
    hasher: &'a mut Sha256,
    size: &'a mut u64,
}

impl Write for HashingWriter<'_> {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        let n = self.file.write(buf)?;
        self.hasher.update(&buf[..n]);
        *self.size = (*self.size).saturating_add(n as u64);
        Ok(n)
    }
    fn flush(&mut self) -> std::io::Result<()> { self.file.flush() }
}

struct StoredFile {
    file_name: String,
    rel_path: String,
    sha256: String,
    size_bytes: i64,
    owns_file: bool,
}

/// Hash and copy without holding the source in one buffer. The content file is
/// published only after its temp sibling has been fully written and synced.
fn store_managed(src: &Path, root: &Path) -> Result<StoredFile> {
    if !src.is_file() {
        return Err(CoreError::AttachmentMissing(src.display().to_string()));
    }
    std::fs::create_dir_all(root)?;
    let staged_path = root.join(format!(".{}.tmp", uuid::Uuid::new_v4().simple()));
    let published = (|| -> Result<StoredFile> {
        let mut staged = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&staged_path)?;
        let mut input = std::fs::File::open(src)?;
        let mut hasher = Sha256::new();
        let mut size = 0u64;
        std::io::copy(
            &mut input,
            &mut HashingWriter { file: &mut staged, hasher: &mut hasher, size: &mut size },
        )?;
        staged.sync_all()?;
        drop(staged);
        let sha = hex::encode(hasher.finalize());
        let rel = content_path(&sha);
        let dest = safe_managed_path(root, &rel)?;
        if let Some(parent) = dest.parent() {
            std::fs::create_dir_all(parent)?;
        }
        let owns_file = if dest.is_file() {
            std::fs::remove_file(&staged_path)?;
            false
        } else {
            match std::fs::rename(&staged_path, &dest) {
                Ok(()) => true,
                Err(err) if dest.is_file() => {
                    let _ = std::fs::remove_file(&staged_path);
                    drop(err);
                    false
                }
                Err(err) => {
                    let _ = std::fs::remove_file(&staged_path);
                    return Err(err.into());
                }
            }
        };
        Ok(StoredFile {
            file_name: file_name_of(src),
            rel_path: rel,
            sha256: sha,
            size_bytes: i64::try_from(size).unwrap_or(i64::MAX),
            owns_file,
        })
    })();
    match published {
        Ok(stored) => Ok(stored),
        Err(err) => {
            let _ = std::fs::remove_file(&staged_path);
            Err(err)
        }
    }
}

fn write_open_copy(root: &Path, dto: &AttachmentDto, bytes: Option<&[u8]>, dir: &Path) -> Result<PathBuf> {
    std::fs::create_dir_all(dir)?;
    let path = dir.join(open_file_name(&dto.file_name));
    let tmp_path = dir.join(format!(".{}.tmp", uuid::Uuid::new_v4().simple()));
    let mut tmp = std::fs::OpenOptions::new().write(true).create_new(true).open(&tmp_path)?;
    match bytes {
        Some(data) => tmp.write_all(data)?,
        None => {
            let rel = dto.rel_path.as_deref().ok_or_else(|| CoreError::AttachmentMissing(dto.id.clone()))?;
            let source = safe_managed_path(root, rel)?;
            let mut input = std::fs::File::open(source)?;
            std::io::copy(&mut input, &mut tmp)?;
        }
    }
    tmp.sync_all()?;
    drop(tmp);
    std::fs::rename(&tmp_path, &path)?;
    Ok(path)
}

fn cleanup_unreferenced(root: &Path, rel: &str) {
    let Ok(path) = safe_managed_path(root, rel) else { return };
    if path.is_file() {
        let _ = std::fs::remove_file(path);
    }
}

fn remove_private_dir(dir: &Path) {
    let _ = std::fs::remove_dir_all(dir);
}

fn safe_managed_path(root: &Path, rel: &str) -> Result<PathBuf> {
    let relative = Path::new(rel);
    if relative.is_absolute() || relative.components().any(|c| !matches!(c, std::path::Component::Normal(_))) {
        return Err(CoreError::Validation("attachment path escapes managed storage".into()));
    }
    Ok(root.join(relative))
}

/// Raster formats a browser can decode from a Blob. SVG/HTML stay out because
/// they are active documents, not images.
pub fn is_raster_preview(file_name: &str, mime_type: Option<&str>) -> bool {
    let mime = mime_type.unwrap_or("").split(';').next().unwrap_or("").trim().to_ascii_lowercase();
    if matches!(
        mime.as_str(),
        "image/png" | "image/jpeg" | "image/gif" | "image/webp" | "image/bmp" | "image/avif"
    ) {
        return true;
    }
    if mime.starts_with("image/") || mime.starts_with("text/") || mime == "image/svg+xml" {
        return false;
    }
    matches!(
        Path::new(file_name)
            .extension()
            .and_then(|ext| ext.to_str())
            .unwrap_or("")
            .to_ascii_lowercase()
            .as_str(),
        "png" | "jpg" | "jpeg" | "gif" | "webp" | "bmp" | "avif"
    )
}

fn open_file_name(file_name: &str) -> String {
    let candidate = file_name
        .split(['/', '\\'])
        .filter(|part| !part.is_empty() && *part != "." && *part != "..")
        .next_back()
        .unwrap_or("file");
    if candidate.contains('\0') { "file".to_string() } else { candidate.to_string() }
}

fn file_name_of(path: &Path) -> String {
    path.file_name()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| "file".to_string())
}

/// `ab/cd/<sha256>` content-addressed relative path (design §5.6).
fn content_path(sha: &str) -> String {
    let a = &sha[0..2];
    let b = &sha[2..4];
    format!("{a}/{b}/{sha}")
}

#[cfg(test)]
mod attachment_tests {
    use super::*;

    #[test]
    fn preview_only_accepts_safe_raster_types() {
        assert!(is_raster_preview("photo.png", None));
        assert!(is_raster_preview("photo.bin", Some("image/jpeg")));
        assert!(!is_raster_preview("active.svg", Some("image/svg+xml")));
        assert!(!is_raster_preview("page.html", Some("text/html")));
    }

    #[test]
    fn opened_copy_keeps_extension_and_cannot_escape_directory() {
        assert_eq!(open_file_name("report.pdf"), "report.pdf");
        assert_eq!(open_file_name("../secret.txt"), "secret.txt");
        assert_eq!(open_file_name("..\\secret.txt"), "secret.txt");
        assert_eq!(open_file_name("archive.tar.gz"), "archive.tar.gz");
        assert_eq!(open_file_name("/very/long/path/report.with.original.extension"), "report.with.original.extension");
    }

}
