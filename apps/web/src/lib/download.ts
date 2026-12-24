/**
 * Downloads by submitting a form (POST), so the browser streams the response
 * to disk instead of holding it in memory, however big the zip.
 */
export function postDownload(url: string, fields: Record<string, string>) {
  const form = document.createElement('form');
  form.method = 'POST';
  form.action = url;
  form.style.display = 'none';
  // Into a hidden frame: a download never navigates the page away, even if it fails.
  let frame = document.querySelector<HTMLIFrameElement>('iframe[name="cloud-download"]');
  if (!frame) {
    frame = document.createElement('iframe');
    frame.name = 'cloud-download';
    frame.hidden = true;
    document.body.append(frame);
  }
  form.target = frame.name;
  for (const [name, value] of Object.entries(fields)) {
    const input = document.createElement('input');
    input.type = 'hidden';
    input.name = name;
    input.value = value;
    form.append(input);
  }
  document.body.append(form);
  form.submit();
  form.remove();
}
