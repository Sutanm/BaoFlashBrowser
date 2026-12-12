/** Consumer decisions for the address outcomes in A3 §6.3. */
export type AddressFailure = 'not-resolved' | 'rect-moved' | 'not-visible' | 'ambiguous' |
  'frame-gone' | 'binding-stale' | 'navigation-stale' | 'surface-rebuilt'

interface RecoveryContext {
  intent: 'read' | 'write'
  hasNextLocator?: boolean
  hasAlternateFrame?: boolean
  canUseSemanticChannel?: boolean
}

export function addressRecovery(failure: AddressFailure, context: RecoveryContext) {
  switch (failure) {
    case 'not-resolved': return context.hasNextLocator ? 'next-locator' : 'reobserve'
    case 'rect-moved': return 'refresh-geometry-and-retry'
    case 'not-visible': return context.canUseSemanticChannel ? 'use-semantic-channel' : 'scroll-into-view'
    case 'ambiguous': return context.intent === 'read' ? 'read-with-ambiguity' : 'disambiguate-before-write'
    case 'frame-gone': return context.hasAlternateFrame ? 'find-alternate-frame' : 'stop'
    case 'binding-stale':
    case 'navigation-stale': return 'discard-short-refs-and-reobserve'
    case 'surface-rebuilt': return 'discard-visual-refs-and-recapture'
  }
}
