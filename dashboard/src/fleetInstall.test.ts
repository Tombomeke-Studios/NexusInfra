import { describe, it, expect } from 'vitest';
import { authorizedKeysLine, batchCounts, fleetFormProblem, fleetInstallInput, forgetJobs, formatElapsed, hostRows, MAX_MACHINES, outcomeLabel, parseMachineList, progressText, rememberedJobs, rememberJobs, splitFix, splitUserAtHost, stepProgress, stepTone } from './fleetInstall';

// The New node form's NexusFleet half (#522), pure.

const fields = { address: ' 10.0.0.5 ', user: ' ubuntu ', port: '22', name: '', location: ' rack 1 ', password: '', sudoPassword: '' };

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
  it('sends the passwords of a fresh machine as typed, and only for a fresh machine (NexusFleet K24)', () => {
    const typed = { ...fields, password: ' pass word ', sudoPassword: 'sudo-pass' };
    expect(fleetInstallInput(typed, true)).toEqual({ address: '10.0.0.5', user: 'ubuntu', port: 22, location: 'rack 1', password: ' pass word ', sudoPassword: 'sudo-pass' });
    expect(fleetInstallInput(typed)).toEqual({ address: '10.0.0.5', user: 'ubuntu', port: 22, location: 'rack 1' });
    expect(fleetInstallInput({ ...fields, sudoPassword: 'sudo-pass' }, true)).not.toHaveProperty('sudoPassword');
  });
  it('asks for the password of a fresh machine', () => {
    expect(fleetFormProblem(fields, true)).toMatch(/password/);
    expect(fleetFormProblem({ ...fields, user: '' }, true)).toMatch(/log in with/);
    expect(fleetFormProblem({ ...fields, password: 'x' }, true)).toBeNull();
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

describe('the words around a job', () => {
  it('splits "user@address" and leaves a plain address alone', () => {
    expect(splitUserAtHost(' ubuntu@10.0.0.5 ')).toEqual({ user: 'ubuntu', address: '10.0.0.5' });
    expect(splitUserAtHost('10.0.0.5')).toBeNull();
    expect(splitUserAtHost('a@b@c')).toBeNull();
  });
  it('sets the Fix apart from the problem', () => {
    expect(splitFix('SSH refused. Fix: add the key')).toEqual({ problem: 'SSH refused.', fix: 'add the key' });
    expect(splitFix('Something broke')).toEqual({ problem: 'Something broke', fix: null });
  });
  it('says outcomes in words, and an unknown one as NexusFleet named it', () => {
    expect(outcomeLabel('AlreadyDone')).toBe('already in order');
    expect(outcomeLabel('Applied')).toBe('done');
    expect(outcomeLabel('Something')).toBe('Something');
  });
  it('counts the time since the start', () => {
    const start = '2026-12-05T18:00:00.000Z';
    expect(formatElapsed(start, Date.parse(start) + 65_000)).toBe('1:05');
    expect(formatElapsed(start, Date.parse(start) + 3_725_000)).toBe('1:02:05');
    expect(formatElapsed(null, 0)).toBeNull();
    expect(formatElapsed('not a date', 0)).toBeNull();
  });
  it('shows the current step, or nothing before the first log line', () => {
    expect(progressText({ id: 'j', state: 'running', progress: { step: 'Docker', message: 'applying' } })).toBe('Docker — applying');
    expect(progressText({ id: 'j', state: 'running', progress: { step: 'Docker' } })).toBe('Docker');
    expect(progressText({ id: 'j', state: 'running', progress: null })).toBeNull();
    expect(progressText(null)).toBeNull();
  });
});

describe('the remembered jobs', () => {
  it('are kept, read back and forgotten; a broken entry reads as none', () => {
    rememberJobs([{ jobId: 'abc', address: '10.0.0.5' }, { jobId: 'def', address: '10.0.0.6' }]);
    expect(rememberedJobs()).toEqual([{ jobId: 'abc', address: '10.0.0.5' }, { jobId: 'def', address: '10.0.0.6' }]);
    forgetJobs();
    expect(rememberedJobs()).toEqual([]);
    sessionStorage.setItem('nexusinfra.fleetInstallJob', '{not json');
    expect(rememberedJobs()).toEqual([]);
    sessionStorage.clear();
  });

  it('reads the one job a tab kept before #579 as a list of one', () => {
    sessionStorage.setItem('nexusinfra.fleetInstallJob', JSON.stringify({ jobId: 'abc', address: '10.0.0.5' }));
    expect(rememberedJobs()).toEqual([{ jobId: 'abc', address: '10.0.0.5' }]);
    sessionStorage.clear();
  });

  it('forgets everything when nothing is left to follow', () => {
    rememberJobs([{ jobId: 'abc', address: '10.0.0.5' }]);
    rememberJobs([]);
    expect(sessionStorage.getItem('nexusinfra.fleetInstallJob')).toBeNull();
  });
});

describe('the several-machines box (#579)', () => {
  it('takes one machine per line, a user before it and a name after it, skipping blanks and comments', () => {
    expect(parseMachineList('192.168.1.21\n\n  ubuntu@192.168.1.22 node-b  \n# the attic\n192.168.1.23 # spare\r\n')).toEqual({
      machines: [{ address: '192.168.1.21' }, { address: '192.168.1.22', user: 'ubuntu', name: 'node-b' }, { address: '192.168.1.23' }],
      problems: [],
    });
  });

  it('names the line of anything it cannot read, an address given twice, and a list over the limit', () => {
    expect(parseMachineList('10.0.0.1 a b').problems).toEqual(['Line 1: one machine per line — an address and, if you like, a name.']);
    expect(parseMachineList('10.0.0.1\n10.0.0.1').problems).toEqual(['10.0.0.1 is in the list twice.']);
    const many = Array.from({ length: MAX_MACHINES + 1 }, (_, i) => `10.0.1.${i}`).join('\n');
    expect(parseMachineList(many).problems).toEqual([`At most ${MAX_MACHINES} machines at once — this list has ${MAX_MACHINES + 1}.`]);
  });

  it('counts how the machines are doing; one the installer did not take counts as failed', () => {
    expect(batchCounts(['succeeded', 'failed', 'refused', 'running', 'queued', undefined])).toEqual({ total: 6, installed: 1, failed: 2, open: 3 });
  });
});


describe('the step list (#579)', () => {
  const step = (outcome: string) => ({ name: 'Docker', outcome, detail: null });

  it('draws each outcome NexusFleet reports with its own tone', () => {
    expect(stepTone('Applied', false)).toBe('done');
    expect(stepTone('AlreadyDone', false)).toBe('unchanged');
    expect(stepTone('Failed', true)).toBe('failed');
    expect(stepTone('NotRun', true)).toBe('skipped');
    expect(stepTone('RolledBack', true)).toBe('skipped');
  });

  it('marks the step without an outcome as current while the job runs, and as skipped once it is over', () => {
    expect(stepTone('', false)).toBe('current');
    expect(stepTone('', true)).toBe('skipped');
  });

  it('never draws an outcome it does not know as a failure', () => {
    expect(stepTone('SomethingNew', false)).toBe('done');
  });

  it('measures progress by the steps that have an outcome, and never claims done before the job is', () => {
    expect(stepProgress([], false)).toBeNull();
    expect(stepProgress([step('Applied'), step('')], false)).toBe(0.5);
    expect(stepProgress([step('Applied'), step('Applied')], false)).toBe(0.95);
    expect(stepProgress([step('Failed')], true)).toBe(1);
  });
});
