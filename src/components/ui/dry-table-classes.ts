/**
 * The list table's cell classes, in a module without 'use client', so a
 * server component can read them as plain strings. Imported from the client
 * module dry-table.tsx a server component would get a reference, not the
 * string, and cn() around it drops the class. dry-table.tsx re-exports them.
 */
export const LIST_BLEED_CLASS = '-mx-2'
export const TH_CLASS =
  'h-8 px-2 text-left align-middle text-[12px] font-medium leading-4 text-muted-foreground border-b-hairline whitespace-nowrap'
export const TD_CLASS = 'h-11 px-2 py-3 border-b-hairline align-top'

/**
 * A row's one action button (Granska, Bokför, Matcha, Visa) on a phone: one width, so the
 * buttons form a column whatever their label.
 */
export const ROW_ACTION_PHONE_CLASS = 'max-sm:min-w-20'
/** Holds the ⋯ menu's place on a phone in a row without one, so the action buttons line up. */
export const ROW_MENU_SPACER_CLASS = 'inline-block w-7 shrink-0 pointer-coarse:w-10 sm:hidden'

/** On a phone the row's cells center vertically: the checkbox, the two-line description,
 * the amount and the 40 px touch button share one middle line. */
export const ROW_PHONE_MIDDLE_CLASS = 'max-sm:*:align-middle'
