import { cn } from '@/lib/utils'

/**
 * Register-detail document grammar (customers, suppliers, articles).
 *
 * A detail page is one flowing document, not a pile of cards: each group of
 * facts is introduced by a 12px kicker over a hairline and set as aligned
 * label/value rows (Stil v3). The kicker's hairline is the only rule;
 * groups are separated by whitespace, never borders.
 */

export function DetailSection({
  kicker,
  help,
  aside,
  children,
  className,
  bodyClassName,
  ...props
}: {
  kicker: string
  /** Section help behind a "?" right after the kicker (convention 7). Pass a <HelpPopover>. */
  help?: React.ReactNode
  /** Optional right-aligned element on the kicker line: a count, a quiet action. */
  aside?: React.ReactNode
  children: React.ReactNode
  className?: string
  /** The body under the kicker: a section that fills a fixed-height column lays it out as a flex column. */
  bodyClassName?: string
} & Omit<React.HTMLAttributes<HTMLElement>, "children">) {
  return (
    <section className={className} {...props}>
      <div className="flex items-baseline justify-between gap-4 border-b border-border pb-2">

        {/* data-ph-unmask: kickers are static i18n chrome in session replays. */}
        <h2 data-ph-unmask="" className="flex items-center gap-2 text-xs font-medium text-muted-foreground">
          {kicker}
          {help}
        </h2>
        {aside}
      </div>
      <div className={cn('mt-3', bodyClassName)}>{children}</div>
    </section>
  )
}

export function DefRow({
  label,
  children,
  className,
  ...props
}: {
  label: string
  children: React.ReactNode
  className?: string
} & React.HTMLAttributes<HTMLDivElement>) {
  return (
    <div
      {...props}
      className={cn(
        'grid grid-cols-1 gap-x-6 gap-y-1 py-2 text-sm sm:grid-cols-[10rem_minmax(0,1fr)]',

        className,
      )}
    >
      {/* data-ph-unmask on the label only: values (children) are user data
          and stay masked in session replays. */}
      <div data-ph-unmask="" className="text-muted-foreground">{label}</div>
      <div className="min-w-0 [overflow-wrap:anywhere]">{children}</div>
    </div>
  )
}

/**
 * Muted placeholder for a value that matters but is not filled in. The en dash
 * is the literal rendered value (same vocabulary as the orders list), which is
 * why it is allowed to be a dash at all.
 */
export function DefEmpty() {
  return <span className="text-muted-foreground">{'–'}</span>
}
