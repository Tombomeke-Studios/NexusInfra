import { cpuCells, formatCores, formatMemory } from '../../wizard';

/**
 * The hardware a server would get, drawn beside what other servers already hold
 * on the node it lands on: a cell per core and a memory bar. Committed, not used:
 * an idle server still holds its cap (#275). Stopped servers are not counted, but
 * drawn see-through after the active ones, since starting them takes room again.
 */
export function HardwarePreview({
  nodeName,
  cpuTotal,
  cpuCommitted,
  cpuReserved,
  cores,
  ramTotalMb,
  ramCommittedMb,
  ramReservedMb,
  ramMb,
}: {
  nodeName: string | null;
  cpuTotal: number | null;
  cpuCommitted: number;
  /** Every server on the node, stopped ones included. Absent from an older orchestrator. */
  cpuReserved?: number;
  cores: number | null;
  ramTotalMb: number | null;
  ramCommittedMb: number;
  ramReservedMb?: number;
  ramMb: number | null;
}) {
  const cpuStopped = Math.max(0, (cpuReserved ?? cpuCommitted) - cpuCommitted);
  const ramStopped = Math.max(0, (ramReservedMb ?? ramCommittedMb) - ramCommittedMb);
  const { cells, coresPerCell } = cpuCells(cpuTotal ?? 0, cpuCommitted, cores ?? 0, cpuStopped);
  const cpuLeft = cpuTotal != null ? cpuTotal - cpuCommitted - (cores ?? 0) : null;
  const ramLeft = ramTotalMb != null ? ramTotalMb - ramCommittedMb - (ramMb ?? 0) : null;
  const pct = (v: number) => (ramTotalMb ? `${Math.max(0, Math.min(100, (v / ramTotalMb) * 100))}%` : '0%');
  const ramOther = ramTotalMb ? Math.min(ramCommittedMb, ramTotalMb) : 0;
  // Stopped servers get only the room this server leaves: they are not counted.
  const ramIdle = ramTotalMb ? Math.max(0, Math.min(ramStopped, ramTotalMb - ramOther - (ramMb ?? 0))) : 0;
  const ramMine = ramTotalMb && ramMb ? Math.min(ramMb, ramTotalMb - ramOther - ramIdle) : 0;
  // Fits on what is active, but not if the stopped servers start too.
  const fitsUnlessStopped =
    (cpuLeft != null && cpuLeft >= 0 && cpuStopped > cpuLeft + 0.004) || (ramLeft != null && ramLeft >= 0 && ramStopped > ramLeft);
  const cut = (v: number) => `${v * 100}%`;

  return (
    <div className="wz-hw" aria-label={nodeName ? `Hardware on ${nodeName}` : 'Hardware'}>
      <div className="wz-hw__row">
        <div className="wz-hw__top">
          <span>CPU{coresPerCell > 1 ? ` · ${coresPerCell} cores a block` : ''}</span>
          <span className="tnum subtle" style={cpuLeft != null && cpuLeft < 0 ? { color: 'var(--color-danger)' } : undefined}>
            {cpuTotal == null ? 'not reported yet' : cpuLeft! < 0 ? `${formatCores(-cpuLeft!)} more than ${nodeName ?? 'the node'} has left` : `${formatCores(cpuLeft!)} of ${cpuTotal} left`}
          </span>
        </div>
        {cells.length > 0 && (
          <div className="wz-cells">
            {cells.map((c, i) => (
              <span key={i} style={{ borderColor: c.other + c.stopped + c.mine >= 1 ? 'transparent' : undefined }}>
                {c.other > 0 && <i className="wz-hw__other" style={{ width: cut(c.other) }} />}
                {c.stopped > 0 && <i className="wz-hw__stopped" style={{ width: cut(c.stopped) }} />}
                {c.mine > 0 && <i className="wz-hw__mine" style={{ width: cut(c.mine) }} />}
              </span>
            ))}
          </div>
        )}
      </div>
      <div className="wz-hw__row">
        <div className="wz-hw__top">
          <span>Memory</span>
          <span className="tnum subtle" style={ramLeft != null && ramLeft < 0 ? { color: 'var(--color-danger)' } : undefined}>
            {ramTotalMb == null ? 'not reported yet' : ramLeft! < 0 ? `${formatMemory(-ramLeft!)} more than ${nodeName ?? 'the node'} has left` : `${formatMemory(ramLeft!)} of ${formatMemory(ramTotalMb)} left`}
          </span>
        </div>
        {ramTotalMb != null && (
          <div className="wz-bar">
            <span className="wz-hw__other" style={{ width: pct(ramOther) }} />
            <span className="wz-hw__stopped" style={{ width: pct(ramIdle) }} />
            <span className={ramLeft != null && ramLeft < 0 ? 'wz-hw__over' : 'wz-hw__mine'} style={{ width: pct(ramMine) }} />
          </div>
        )}
      </div>
      {fitsUnlessStopped && <div className="wz-hw__note">Fits, unless its stopped servers start too.</div>}
      <div className="wz-key">
        <span><i className="wz-hw__other" />Other servers</span>
        {(cpuStopped > 0 || ramStopped > 0) && <span><i className="wz-hw__stopped" />Stopped (not counted)</span>}
        <span><i className="wz-hw__mine" />This one</span>
        <span><i style={{ background: 'var(--color-surface-2)', border: '1px solid var(--color-border)' }} />Free</span>
      </div>
    </div>
  );
}
