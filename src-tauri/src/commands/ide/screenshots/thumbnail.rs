//! Project thumbnail capture and retrieval.

use crate::errors::CommandError;
use crate::types::{ProjectMetadata, PROJECT_METADATA_SCHEMA_VERSION};
use crate::utils::validate_project_path;
use std::collections::HashSet;
use std::path::Path;
use std::sync::{LazyLock, Mutex};

/// Projects with a thumbnail capture currently in flight. The 5-minute timer,
/// its retry ladder, and multiple windows can all invoke captures with no
/// coordination; without this guard each overlapping call spawned another
/// headless browser against an already-busy dev server (issue #387).
static CAPTURES_IN_FLIGHT: LazyLock<Mutex<HashSet<String>>> =
    LazyLock::new(|| Mutex::new(HashSet::new()));
/// Serializes the short final file/metadata update so a concurrent auto-capture
/// cannot replace an upload before its custom-thumbnail lock is recorded.
static THUMBNAIL_WRITE_LOCK: LazyLock<Mutex<()>> = LazyLock::new(|| Mutex::new(()));

/// RAII claim on a project's capture slot — released on every exit path,
/// including timeouts and panics.
struct CaptureClaim(String);

impl CaptureClaim {
    fn try_new(project: &Path) -> Option<Self> {
        let key = project.to_string_lossy().to_string();
        let mut in_flight = CAPTURES_IN_FLIGHT
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        in_flight.insert(key.clone()).then(|| Self(key))
    }
}

impl Drop for CaptureClaim {
    fn drop(&mut self) {
        CAPTURES_IN_FLIGHT
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .remove(&self.0);
    }
}

/// Name the exit codes a capture browser reports when it dies with no output
/// at all: Crashpad's `kCrashExitCodeNoDump` (0xFFFF7001 — the crash server
/// never answered, so the process self-terminated after its internal wait,
/// issue #821) and Windows NTSTATUS fatal-exception codes such as
/// STATUS_ACCESS_VIOLATION (0xC0000005 — issue #705). Either way the browser
/// process itself crashed: an environment-level failure (damaged browser
/// install, graphics driver, security software), not an app malfunction.
pub(super) fn browser_crash_exit_message(code: i32) -> Option<String> {
    /// Crashpad's `kCrashExitCodeNoDump`.
    const CRASHPAD_NO_DUMP: i32 = -36863;
    if code == CRASHPAD_NO_DUMP {
        return Some(
            "The capture browser crashed and self-terminated without a diagnostic dump."
                .to_string(),
        );
    }
    // NTSTATUS values with the error severity bits set (0xC0000000–0xCFFFFFFF)
    // are the crash codes Windows reports for a fatally faulting process; the
    // warning-severity range (0x80000000–0x8FFFFFFF) holds the unhandled
    // exceptions that end one just as fatally, e.g. STATUS_BREAKPOINT
    // 0x80000003 — an int3 trap reaching the default handler, typically
    // security software's hooks or a Chromium CHECK (issue #961).
    let unsigned = code as u32;
    if (0xC000_0000..=0xCFFF_FFFF).contains(&unsigned)
        || (0x8000_0000..=0x8FFF_FFFF).contains(&unsigned)
    {
        return Some(format!(
            "The capture browser crashed (Windows fatal exception 0x{unsigned:08X})."
        ));
    }
    None
}

/// Map an `image` crate failure decoding user-uploaded thumbnail bytes to an
/// actionable error. "The image format could not be determined" means the
/// magic bytes matched no decoder we ship — commonly HEIC, the default photo
/// format on macOS/iOS, plus BMP/TIFF/AVIF/ICO — a fact about the user's
/// file, not an app malfunction (issue #649). A decode failure mid-stream
/// means the file is corrupt or truncated. Both are expected user-input
/// states; only genuinely unexplained failures stay reportable.
fn humanize_image_decode_error(err: image::ImageError) -> CommandError {
    match err {
        image::ImageError::Unsupported(_) => CommandError::expected(
            "That file isn't a recognized image format. Please upload a PNG, JPEG, GIF, or \
             WEBP image — HEIC photos (the iPhone/macOS default) need converting to one of \
             those first.",
        ),
        image::ImageError::Decoding(_) => CommandError::expected(
            "That image couldn't be read — the file appears to be corrupted or truncated. \
             Try re-exporting it as PNG or JPEG, then upload again.",
        ),
        other => format!("Could not read uploaded image: {other}").into(),
    }
}

/// Returns true when project metadata protects the thumbnail as user-supplied.
/// Missing metadata means there is no custom thumbnail; unreadable or malformed
/// metadata fails closed so auto-capture cannot overwrite a lock it cannot read.
fn is_thumbnail_locked(project: &Path) -> Result<bool, CommandError> {
    let metadata_path = project.join(".shipstudio").join("project.json");
    let contents = match std::fs::read_to_string(&metadata_path) {
        Ok(contents) => contents,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(false),
        Err(error) => {
            return Err(crate::utils::classify_fs_error(
                "read this project's metadata",
                &metadata_path,
                &error,
            ));
        }
    };
    let metadata = serde_json::from_str::<ProjectMetadata>(&contents).map_err(|error| {
        CommandError::expected(format!(
            "Project metadata could not be read, so its thumbnail was left unchanged: {error}"
        ))
    })?;
    Ok(metadata.custom_thumbnail.unwrap_or(false))
}

const MIN_THUMBNAIL_WIDTH: u32 = 320;
const MIN_THUMBNAIL_HEIGHT: u32 = 200;
const MIN_DIFFERENT_PIXELS: u64 = 32;

/// Reject captures that are too small or visually uniform. The page-side
/// readiness checks catch empty DOMs and framework error overlays; this final
/// image check also catches browser error frames and blank render surfaces.
fn validate_thumbnail_image(image: &image::DynamicImage) -> Result<(), CommandError> {
    let (width, height) = (image.width(), image.height());
    if width < MIN_THUMBNAIL_WIDTH || height < MIN_THUMBNAIL_HEIGHT {
        return Err(CommandError::expected(format!(
            "The homepage capture was only {width}×{height}; the previous thumbnail was kept."
        )));
    }

    let pixels = image.to_rgb8();
    let mut color_counts = [0u32; 4096];
    for pixel in pixels.pixels() {
        let color = ((pixel[0] as usize >> 4) << 8)
            | ((pixel[1] as usize >> 4) << 4)
            | (pixel[2] as usize >> 4);
        color_counts[color] += 1;
    }
    let total_pixels = u64::from(width) * u64::from(height);
    let dominant_color_pixels = u64::from(color_counts.into_iter().max().unwrap_or(0));
    if total_pixels.saturating_sub(dominant_color_pixels) >= MIN_DIFFERENT_PIXELS {
        return Ok(());
    }

    Err(CommandError::expected(
        "The homepage capture was blank or nearly uniform; the previous thumbnail was kept.",
    ))
}

/// Reserve a unique PNG path in the destination directory. TempPath removes
/// the file on every return path, including browser, decode, and save failures.
fn temporary_thumbnail_path(
    directory: &Path,
    prefix: &str,
) -> Result<tempfile::TempPath, CommandError> {
    let file = tempfile::Builder::new()
        .prefix(prefix)
        .suffix(".png")
        .tempfile_in(directory)
        .map_err(|error| {
            crate::utils::classify_fs_error("create a temporary thumbnail", directory, &error)
        })?;
    Ok(file.into_temp_path())
}

fn image_save_error(path: &Path, error: image::ImageError) -> CommandError {
    match error {
        image::ImageError::IoError(io_error) => {
            crate::utils::classify_fs_error("save this project's thumbnail", path, &io_error)
        }
        other => format!("Failed to encode thumbnail: {other}").into(),
    }
}

/// Replace a thumbnail only after the candidate is complete. The same-directory
/// rename atomically replaces an existing regular file on Unix and Windows.
fn replace_thumbnail_file(source: &Path, destination: &Path) -> Result<(), CommandError> {
    std::fs::rename(source, destination).map_err(|error| {
        crate::utils::classify_fs_error("publish this project's thumbnail", destination, &error)
    })
}

fn save_thumbnail_candidate(
    image: &image::DynamicImage,
    directory: &Path,
) -> Result<tempfile::TempPath, CommandError> {
    let candidate = temporary_thumbnail_path(directory, ".thumbnail-candidate-")?;
    image
        .resize(640, 400, image::imageops::FilterType::Lanczos3)
        .save(&candidate)
        .map_err(|error| image_save_error(&candidate, error))?;
    Ok(candidate)
}

/// Validate and publish a browser capture while preserving any existing image
/// on failure or if a custom-thumbnail lock was set while the browser ran.
#[derive(serde::Serialize)]
pub struct ThumbnailPublication {
    path: String,
    published: bool,
}

fn publish_captured_thumbnail(
    project: &Path,
    capture_path: &Path,
) -> Result<ThumbnailPublication, CommandError> {
    let shipstudio_dir = project.join(".shipstudio");
    let thumbnail_path = shipstudio_dir.join("thumbnail.png");
    let captured_image = image::open(capture_path).map_err(|error| {
        CommandError::expected(format!(
            "The homepage capture was not a readable image ({error}); the previous thumbnail was kept."
        ))
    })?;
    validate_thumbnail_image(&captured_image)?;
    let candidate = save_thumbnail_candidate(&captured_image, &shipstudio_dir)?;

    let _write_lock = THUMBNAIL_WRITE_LOCK
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    if is_thumbnail_locked(project)? {
        tracing::info!(
            "Skipping automatic thumbnail publish; custom thumbnail was set during capture"
        );
        return Ok(ThumbnailPublication {
            path: thumbnail_path.to_string_lossy().to_string(),
            published: false,
        });
    }
    replace_thumbnail_file(&candidate, &thumbnail_path)?;
    Ok(ThumbnailPublication {
        path: thumbnail_path.to_string_lossy().to_string(),
        published: true,
    })
}

#[tauri::command]
#[tracing::instrument(fields(project = %project_path))]
pub async fn capture_project_thumbnail(
    project_path: String,
    url: String,
) -> Result<ThumbnailPublication, CommandError> {
    let project = validate_project_path(&project_path)?;

    let Some(_claim) = CaptureClaim::try_new(&project) else {
        return Err(CommandError::expected(
            "A thumbnail capture for this project is already in progress",
        ));
    };

    let thumbnail_path = project.join(".shipstudio").join("thumbnail.png");
    if is_thumbnail_locked(&project)? {
        tracing::info!("Skipping auto-capture; custom thumbnail in place");
        return Ok(ThumbnailPublication {
            path: thumbnail_path.to_string_lossy().to_string(),
            published: false,
        });
    }

    if !super::dev_server_listening_with_retry(&url).await {
        tracing::warn!("Dev server health check failed for {}", url);
        return Err(CommandError::expected(
            "The dev server is not responding, so the previous thumbnail was kept.",
        ));
    }

    let shipstudio_dir = project.join(".shipstudio");
    std::fs::create_dir_all(&shipstudio_dir).map_err(|error| {
        crate::utils::classify_fs_error(
            "create this project's .shipstudio folder",
            &shipstudio_dir,
            &error,
        )
    })?;
    let capture_path = temporary_thumbnail_path(&shipstudio_dir, ".thumbnail-capture-")?;

    super::playwright::capture_thumbnail_with_playwright(&url, &capture_path).await?;
    publish_captured_thumbnail(&project, &capture_path)
}

#[tauri::command]
#[tracing::instrument(fields(project = %project_path))]
pub async fn get_project_thumbnail(project_path: String) -> Result<Option<String>, CommandError> {
    let project = validate_project_path(&project_path)?;
    let thumbnail_path = project.join(".shipstudio").join("thumbnail.png");

    if thumbnail_path.exists() {
        // Return as base64 data URL for easy display
        use base64::Engine;
        // classify_fs_error: labels the op/path and turns environment denials
        // (TCC, Windows access-denied) into Expected (issues #596, #625).
        let data = std::fs::read(&thumbnail_path).map_err(|e| {
            crate::utils::classify_fs_error("read this project's thumbnail", &thumbnail_path, &e)
        })?;
        let base64_data = base64::engine::general_purpose::STANDARD.encode(&data);
        Ok(Some(format!("data:image/png;base64,{base64_data}")))
    } else {
        Ok(None)
    }
}

/// Save a user-supplied image as the project's thumbnail and lock
/// auto-capture so subsequent dev-server-driven captures don't overwrite
/// it. Returns the new thumbnail as a base64 data URL so the dashboard
/// can refresh without a second round-trip.
#[tauri::command]
#[tracing::instrument(skip(image_data), fields(project = %project_path, bytes = image_data.len()))]
pub async fn upload_project_thumbnail(
    project_path: String,
    image_data: Vec<u8>,
) -> Result<String, CommandError> {
    use base64::Engine;

    if image_data.is_empty() {
        return Err("Empty image upload".to_string().into());
    }

    let project = validate_project_path(&project_path)?;
    let shipstudio_dir = project.join(".shipstudio");
    if !shipstudio_dir.exists() {
        std::fs::create_dir_all(&shipstudio_dir).map_err(|e| {
            crate::utils::classify_fs_error(
                "create this project's .shipstudio folder",
                &shipstudio_dir,
                &e,
            )
        })?;
    }

    // Decode through the `image` crate — gives us format detection + a
    // hard reject for non-image input. Then re-encode as PNG at the same
    // 640px width as the auto-capture path so the dashboard renders
    // consistently regardless of source. Unrecognized/corrupt input gets a
    // human message naming the supported formats instead of the crate's raw
    // "format could not be determined" (issue #649).
    let img = image::load_from_memory(&image_data).map_err(humanize_image_decode_error)?;
    let thumbnail_path = shipstudio_dir.join("thumbnail.png");
    let candidate = save_thumbnail_candidate(&img, &shipstudio_dir)?;
    let _write_lock = THUMBNAIL_WRITE_LOCK
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);

    // Mark the metadata so capture_project_thumbnail no-ops next time.
    // Reads-then-writes the whole file rather than calling the
    // sibling tauri command directly so we stay synchronous on disk.
    let metadata_path = shipstudio_dir.join("project.json");
    let mut metadata: ProjectMetadata = if metadata_path.exists() {
        let contents = std::fs::read_to_string(&metadata_path).map_err(|e| {
            crate::utils::classify_fs_error("read project metadata", &metadata_path, &e)
        })?;
        let mut existing: ProjectMetadata = serde_json::from_str(&contents)
            .map_err(|e| format!("Failed to parse project metadata: {e}"))?;
        existing.migrate();
        existing
    } else {
        ProjectMetadata::default()
    };
    let previous_custom_thumbnail = metadata.custom_thumbnail;
    metadata.custom_thumbnail = Some(true);
    metadata.schema_version = PROJECT_METADATA_SCHEMA_VERSION;
    crate::commands::projects::save_project_metadata(&project, &metadata)?;

    if let Err(publish_error) = replace_thumbnail_file(&candidate, &thumbnail_path) {
        metadata.custom_thumbnail = previous_custom_thumbnail;
        if let Err(rollback_error) =
            crate::commands::projects::save_project_metadata(&project, &metadata)
        {
            tracing::error!(
                error = %rollback_error,
                "Failed to restore custom-thumbnail metadata after upload publish failure"
            );
        }
        return Err(publish_error);
    }

    let bytes = std::fs::read(&thumbnail_path).map_err(|e| {
        crate::utils::classify_fs_error("read this project's thumbnail", &thumbnail_path, &e)
    })?;
    let base64_data = base64::engine::general_purpose::STANDARD.encode(&bytes);
    Ok(format!("data:image/png;base64,{base64_data}"))
}

#[cfg(test)]
mod thumbnail_readiness_tests {
    use super::*;
    use image::{DynamicImage, Rgb, RgbImage};

    fn content_image() -> DynamicImage {
        let mut image = RgbImage::from_pixel(1280, 800, Rgb([255, 255, 255]));
        for y in 300..500 {
            for x in 500..780 {
                image.put_pixel(x, y, Rgb([20, 80, 180]));
            }
        }
        DynamicImage::ImageRgb8(image)
    }

    #[test]
    fn uniform_capture_is_rejected_and_previous_thumbnail_is_preserved() {
        let project = tempfile::tempdir().unwrap();
        let shipstudio_dir = project.path().join(".shipstudio");
        std::fs::create_dir_all(&shipstudio_dir).unwrap();
        let thumbnail_path = shipstudio_dir.join("thumbnail.png");
        let capture_path = project.path().join("blank.png");
        std::fs::write(&thumbnail_path, b"previous thumbnail").unwrap();

        let blank = DynamicImage::ImageRgb8(RgbImage::from_pixel(1280, 800, Rgb([255, 255, 255])));
        blank.save(&capture_path).unwrap();

        assert!(publish_captured_thumbnail(project.path(), &capture_path).is_err());
        assert_eq!(
            std::fs::read(thumbnail_path).unwrap(),
            b"previous thumbnail"
        );
    }

    #[test]
    fn custom_thumbnail_lock_blocks_a_late_auto_capture_publish() {
        let project = tempfile::tempdir().unwrap();
        let shipstudio_dir = project.path().join(".shipstudio");
        std::fs::create_dir_all(&shipstudio_dir).unwrap();
        let thumbnail_path = shipstudio_dir.join("thumbnail.png");
        let metadata_path = shipstudio_dir.join("project.json");
        let capture_path = project.path().join("capture.png");
        let mut metadata = ProjectMetadata::default();
        metadata.custom_thumbnail = Some(true);
        std::fs::write(&metadata_path, serde_json::to_vec(&metadata).unwrap()).unwrap();
        std::fs::write(&thumbnail_path, b"user thumbnail").unwrap();
        content_image().save(&capture_path).unwrap();

        let result = publish_captured_thumbnail(project.path(), &capture_path).unwrap();
        assert_eq!(result.path, thumbnail_path.to_string_lossy().to_string());
        assert!(!result.published);
        assert_eq!(std::fs::read(thumbnail_path).unwrap(), b"user thumbnail");
    }

    #[tokio::test]
    async fn failed_upload_publish_restores_previous_custom_thumbnail_flag() {
        use std::io::Cursor;

        let project = tempfile::tempdir().unwrap();
        let shipstudio_dir = project.path().join(".shipstudio");
        std::fs::create_dir_all(&shipstudio_dir).unwrap();
        let thumbnail_path = shipstudio_dir.join("thumbnail.png");
        std::fs::create_dir(&thumbnail_path).unwrap();

        let mut metadata = ProjectMetadata::default();
        metadata.custom_thumbnail = Some(false);
        crate::commands::projects::save_project_metadata(project.path(), &metadata).unwrap();

        let mut image_data = Cursor::new(Vec::new());
        content_image()
            .write_to(&mut image_data, image::ImageFormat::Png)
            .unwrap();

        let result = upload_project_thumbnail(
            project.path().to_string_lossy().into_owned(),
            image_data.into_inner(),
        )
        .await;

        assert!(result.is_err(), "publishing over a directory must fail");
        let written: ProjectMetadata = serde_json::from_str(
            &std::fs::read_to_string(shipstudio_dir.join("project.json")).unwrap(),
        )
        .unwrap();
        assert_eq!(written.custom_thumbnail, Some(false));
        assert!(
            thumbnail_path.is_dir(),
            "failed publish must retain destination"
        );
    }

    #[test]
    fn undersized_capture_is_rejected() {
        let image = DynamicImage::ImageRgb8(RgbImage::from_pixel(
            MIN_THUMBNAIL_WIDTH - 1,
            MIN_THUMBNAIL_HEIGHT,
            Rgb([255, 255, 255]),
        ));
        assert!(validate_thumbnail_image(&image).is_err());
    }

    #[test]
    fn crash_exit_codes_remain_classified_for_other_playwright_screenshots() {
        for code in [-36863, 0xC000_0005u32 as i32, -2147483645] {
            assert!(browser_crash_exit_message(code).is_some());
        }
        assert_eq!(browser_crash_exit_message(1), None);
    }
}

#[cfg(test)]
mod upload_decode_error_tests {
    use super::*;

    #[test]
    fn unrecognized_format_is_expected_and_names_supported_formats() {
        // Bytes matching no decoder's magic signature — the shape a HEIC
        // upload produces (issue #649).
        let err = image::load_from_memory(&[0u8; 32]).expect_err("garbage must not decode");
        match humanize_image_decode_error(err) {
            CommandError::Expected { message } => {
                for fmt in ["PNG", "JPEG", "GIF", "WEBP"] {
                    assert!(message.contains(fmt), "missing {fmt} in: {message}");
                }
                assert!(message.contains("HEIC"), "got: {message}");
            }
            other => panic!("expected Expected, got {other:?}"),
        }
    }

    #[test]
    fn truncated_png_is_expected_corruption_message() {
        // Valid PNG magic, garbage after — recognized format, broken file.
        let mut bytes = vec![0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A];
        bytes.extend_from_slice(&[0u8; 16]);
        let err = image::load_from_memory(&bytes).expect_err("truncated png must not decode");
        match humanize_image_decode_error(err) {
            CommandError::Expected { message } => {
                assert!(message.contains("corrupted or truncated"), "got: {message}");
            }
            other => panic!("expected Expected, got {other:?}"),
        }
    }
}

#[cfg(test)]
mod capture_claim_tests {
    use super::*;

    #[test]
    fn second_claim_for_same_project_is_rejected_until_first_drops() {
        let project = Path::new("/tmp/shipstudio-claim-test-project");
        let first = CaptureClaim::try_new(project);
        assert!(first.is_some(), "first claim should succeed");
        assert!(
            CaptureClaim::try_new(project).is_none(),
            "overlapping claim must be rejected while the first is alive"
        );
        drop(first);
        assert!(
            CaptureClaim::try_new(project).is_some(),
            "slot must be released when the claim drops"
        );
    }

    #[test]
    fn claims_for_different_projects_are_independent() {
        let _a = CaptureClaim::try_new(Path::new("/tmp/shipstudio-claim-test-a")).unwrap();
        assert!(CaptureClaim::try_new(Path::new("/tmp/shipstudio-claim-test-b")).is_some());
    }
}
