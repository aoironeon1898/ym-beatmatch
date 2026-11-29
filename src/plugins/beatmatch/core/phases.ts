// Transition phases and the allowed moves between them (design §7). Pure.
export type Phase =
  | 'idle' // nothing scheduled
  | 'preparing' // fetching / decoding A and B
  | 'ready' // plan exists, waiting for handoff time
  | 'armed' // A locked, tail + intro scheduled on the ctx clock
  | 'overlap' // tail and B intro PCM audible, YTM's B loading/aligning muted
  | 'introSolo' // tail finished, only B intro PCM audible, aligning YTM's B
  | 'finishing' // swapping intro PCM → YTM's B
  | 'recovering'; // aborting: restore player, stop voices

const ALLOWED: Record<Phase, readonly Phase[]> = {
  idle: ['preparing'],
  preparing: ['ready', 'idle', 'recovering'],
  ready: ['armed', 'preparing', 'idle', 'recovering'],
  armed: ['overlap', 'ready', 'recovering'],
  overlap: ['introSolo', 'finishing', 'recovering'],
  introSolo: ['finishing', 'recovering'],
  finishing: ['idle', 'recovering'],
  recovering: ['idle'],
};

export const canMove = (from: Phase, to: Phase) => ALLOWED[from].includes(to);

/** Phases where our own voices may be audible and the player may be faded. */
export const isAudible = (p: Phase) =>
  p === 'overlap' || p === 'introSolo' || p === 'finishing';

export const ALL_PHASES = Object.keys(ALLOWED) as Phase[];
