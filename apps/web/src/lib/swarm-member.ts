/** Role and state of a drone in the swarm operation shown (see the live console's `swarmOf`). */
export interface SwarmRole {
  label: string;
  state: string;
}

/** True while the drone flies in a running swarm operation (not left it, not done with it). */
export const inSwarmOperation = (s: SwarmRole | null | undefined): boolean => !!s && s.state !== 'detached' && s.state !== 'done';

/**
 * Said before a member of a running swarm operation is flown from the console: a command (any but a
 * photo), manual control, or control taken by another member takes it out of the operation (the
 * server detaches it), and the others then keep clear of where it may fly.
 */
export function swarmLeaveText(name: string, what = 'A command from here'): string {
  return `${name} flies in a swarm operation. ${what} takes it out of the operation: the others no longer wait for it, and keep clear of where it may fly – they hold, or are moved up or down, where their way comes within 10 m of it.`;
}

/** The question asked before `command` is sent to a drone (null: sent without asking). */
export function commandQuestion(name: string, command: string, inSwarm: boolean, confirmText?: string): string | null {
  if (!inSwarm || command === 'camera_photo') return confirmText ?? null;
  return `${swarmLeaveText(name)}\n\n${confirmText ?? `Send "${command.replace(/_/g, ' ')}" to ${name}?`}`;
}

/** A member's message says the operator left it out of its operation (see `canLeaveOut`). */
export const leftOut = (message: string | null | undefined): boolean => /^Left out by | – left out by /.test(message ?? '');

const OP_ENDED = new Set(['completed', 'aborted', 'failed']);

/**
 * Whether the console offers to leave member `m` of operation `op` out: its data link is lost – its
 * drone offline, or the member says so – while the others still wait for it or keep clear of where it
 * may fly, and it is not left out already. One done (landed with its operation) or never uploaded to
 * is waited for by none. After the operation ended, the drones it released keep clear of it while they
 * fly: offered only while another of its drones is in the air (`drones`: the live states).
 */
export function canLeaveOut(
  op: { state: string; members: readonly { droneId: string }[] },
  m: { droneId: string; state: string; message: string | null },
  drones: Readonly<Record<string, { online: boolean; telemetry: { inAir: boolean } | null } | undefined>>,
): boolean {
  if (m.state === 'done' || m.state === 'upload_failed' || leftOut(m.message)) return false;
  const d = drones[m.droneId];
  const lost = (!!d && !d.online) || (!!m.message?.startsWith('Data link lost') && m.state !== 'detached');
  if (!lost) return false;
  return !OP_ENDED.has(op.state) || op.members.some((o) => o.droneId !== m.droneId && !!drones[o.droneId]?.telemetry?.inAir);
}
