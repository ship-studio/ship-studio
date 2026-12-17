/** Show consistent feedback for manual thumbnail captures. */
export function showThumbnailCaptureFeedback(
  result: { thumbnailData: string | null; changed: boolean } | null,
  showToast: (message: string, type?: 'success' | 'error' | 'info') => void
) {
  if (!result)
    return showToast('A thumbnail capture for this project is already in progress.', 'info');
  if (!result.thumbnailData) return showToast('No thumbnail image is available yet.', 'info');
  showToast(
    result.changed ? 'Project thumbnail regenerated' : 'Thumbnail image unchanged',
    result.changed ? 'success' : 'info'
  );
}
