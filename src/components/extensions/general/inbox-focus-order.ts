const FOCUSABLE = 'a[href],button,input,select,textarea,summary,[tabindex]'

function focusableWithin(root: ParentNode): HTMLElement[] {
  return Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE)).filter(element =>
    element.tabIndex >= 0 && !element.matches(':disabled') && !element.closest('[inert]') &&
    element.getClientRects().length > 0 && getComputedStyle(element).visibility !== 'hidden',
  )
}

/** Follow the mobile inline order while leaving the editor mounted in its stable React parent. */
export function focusInlineInboxDetails(root: HTMLElement, target: EventTarget | null, backwards: boolean): boolean {
  const details = root.querySelector<HTMLElement>('[data-inbox-details]')
  const selectedRow = Array.from(root.querySelectorAll<HTMLElement>('[data-inbox-row]'))
    .find(row => row.dataset.inboxRow === details?.dataset.inboxDetails)
  if (!details || !selectedRow || !(target instanceof HTMLElement)) return false
  const original = focusableWithin(root)
  const detailControls = original.filter(element => details.contains(element))
  const ordered = original.filter(element => !details.contains(element))
  const rowEnd = ordered.findLastIndex(element => selectedRow.contains(element))
  if (rowEnd < 0 || detailControls.length === 0) return false
  ordered.splice(rowEnd + 1, 0, ...detailControls)
  const index = ordered.indexOf(target)
  if (index < 0) return false
  const step = backwards ? -1 : 1
  let next: HTMLElement | undefined = ordered[index + step]
  if (!next) {
    const documentControls = focusableWithin(root.ownerDocument)
    const boundary = backwards ? original[0] : original.at(-1)
    next = boundary ? documentControls[documentControls.indexOf(boundary) + step] : undefined
  }
  if (!next || next === original[original.indexOf(target) + step]) return false
  next.focus()
  return root.ownerDocument.activeElement === next
}
