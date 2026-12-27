// Textarea offsets are UTF-16 indices, so measure wrapping at the actual editing width.
export function caretTop(field: HTMLTextAreaElement, start: number) {
  const style = getComputedStyle(field);
  if (!start) return Number.parseFloat(style.paddingTop);
  const measure = field.cloneNode(false) as HTMLTextAreaElement;
  measure.removeAttribute('id');
  measure.style.cssText = 'position:absolute; visibility:hidden; height:0; min-height:0';
  measure.style.width = style.width;
  measure.value = field.value.slice(0, start);
  field.after(measure);
  const top = measure.scrollHeight;
  measure.remove();
  return top - Number.parseFloat(style.lineHeight) - Number.parseFloat(style.paddingBottom);
}

// Resizing a textarea and restoring its selection both leave scrollTop unchanged.
export function revealTextareaCaret(field: HTMLTextAreaElement) {
  const height = field.clientHeight;
  if (!height || field.scrollHeight <= height + 1) return;
  const caret = field.selectionDirection === 'backward' ? field.selectionStart : field.selectionEnd;
  if (caret === field.value.length) {
    field.scrollTop = field.scrollHeight;
    return;
  }
  const top = caretTop(field, caret);
  const line = Number.parseFloat(getComputedStyle(field).lineHeight);
  if (top < field.scrollTop || top + line > field.scrollTop + height) {
    field.scrollTop = top - (height - line) / 2;
  }
}
