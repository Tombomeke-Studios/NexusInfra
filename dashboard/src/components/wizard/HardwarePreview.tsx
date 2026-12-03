import { cpuCells, formatCores, formatMemory } from '../../wizard';

/**
 * The hardware a server would get, drawn beside what other servers already hold
 * on the node it lands on: a cell per core and a memory bar. Committed, not used:
 * an idle server still holds its cap (#275).
 */
export function HardwarePreview({
  nodeName,
  cpuTotal,
  cpuCommitted,
  cores,
  ramTotalMb,
  ramCommittedMb,
  ramMb,
}: {
  nodeName: string | null;
  cpuTotal: number | null;
  cpuCommitted: number;
  cores: number | null;
  ramTotalMb: number | null;
  ramCommittedMb: number;
  ramMb: number | null;
}) {
  const { cells, coresPerCell } = cpuCells(cpuTotal ?? 0, cpuCommitted, cores ?? 0);
  const cpuLeft = cpuTotal != null ? cpuTotal - cpuCommitted - (cores ?? 0) : null;
  const ramLeft = ramTotalMb != null ? ramTotalMb - ramCommittedMb - (ramMb ?? 0) : null;
  const pct = (v: number) => (ramTotalMb ? `${Math.max(0, Math.min(100, (v / ramTotalMb) * 100))}%` : '0%');
  const ramOther = ramTotalMb ? Math.min(ramCommittedMb, ramTotalMb) : 0;
  const ramMine = ramTotalMb && ramMb ? Math.min(ramMb, ramTotalMb - ramOther) : 0;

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
              <span
                key={i}
                style={{
                  background:
                    c.other + c.mine === 0
                      ? undefined
                      : `linear-gradient(90deg, var(--color-border-strong) ${c.other * 100}%, var(--color-primary-solid) ${c.other * 100}% ${(c.other + c.mine) * 100}%, var(--color-surface-2) ${(c.other + c.mine) * 100}%)`,
                  borderColor: c.other + c.mine >= 1 ? 'transparent' : undefined,
                }}
              />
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
            <span className={ramLeft != null && ramLeft < 0 ? 'wz-hw__over' : 'wz-hw__mine'} style={{ width: pct(ramMine) }} />
          </div>
        )}
      </div>
      <div className="wz-key">
        <span><i style={{ background: 'var(--color-border-strong)' }} />Other servers</span>
        <span><i style={{ background: 'var(--color-primary-solid)' }} />This one</span>
        <span><i style={{ background: 'var(--color-surface-2)', border: '1px solid var(--color-border)' }} />Free</span>
      </div>
    </div>
  );
}
