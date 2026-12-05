import { describe, it, expect } from 'vitest';
import { authorizedKeysLine, fleetFormProblem, fleetInstallInput, hostRows } from './fleetInstall';

// The New node form's NexusFleet half (#522), pure.

const fields = { address: ' 10.0.0.5 ', user: ' ubuntu ', port: '22', name: '', location: ' rack 1 ' };

describe('authorizedKeysLine', () => {
  it('appends the key, single-quoted, and fixes the permissions sshd insists on', () => {
    expect(authorizedKeysLine('ssh-ed25519 AAAA nexusfleet-runner\n')).toBe(
      "mkdir -p ~/.ssh && chmod 700 ~/.ssh && echo 'ssh-ed25519 AAAA nexusfleet-runner' >> ~/.ssh/authorized_keys && chmod 600 ~/.ssh/authorized_keys",
    );
  });
  it('cannot be made to run anything else by a quote in the key', () => {
    expect(authorizedKeysLine("a'; rm -rf ~; echo '")).toContain(`echo 'a'\\''; rm -rf ~; echo '\\''' >>`);
  });
});

describe('the form', () => {
  it('sends trimmed fields, the port as a number, and leaves blanks out', () => {
    expect(fleetInstallInput(fields)).toEqual({ address: '10.0.0.5', user: 'ubuntu', port: 22, location: 'rack 1' });
  });
  it('asks for an address, a user and a real port', () => {
    expect(fleetFormProblem({ ...fields, address: ' ' })).toMatch(/address/);
    expect(fleetFormProblem({ ...fields, user: '' })).toMatch(/SSH user/);
    expect(fleetFormProblem({ ...fields, port: '70000' })).toMatch(/1 to 65535/);
    expect(fleetFormProblem({ ...fields, port: '' })).toBeNull();
    expect(fleetFormProblem(fields)).toBeNull();
  });
});

describe('hostRows', () => {
  it('reads NexusFleet’s PascalCase install results', () => {
    const rows = hostRows([
      { Host: 'node-10-0-0-5', Success: false, Changed: true, Step: 'Docker', Error: 'apt is locked. Fix: wait and run again', Steps: [{ Name: 'Docker', Outcome: 'Failed', Detail: 'apt lock' }] },
    ]);
    expect(rows).toEqual([
      { host: 'node-10-0-0-5', success: false, changed: true, step: 'Docker', error: 'apt is locked. Fix: wait and run again', steps: [{ name: 'Docker', outcome: 'Failed', detail: 'apt lock' }] },
    ]);
  });
  it('ignores anything that is not a result', () => {
    expect(hostRows(null)).toEqual([]);
    expect(hostRows(['x', null, {}])).toEqual([{ host: 'host', success: null, changed: null, step: null, error: null, steps: [] }]);
  });
});
