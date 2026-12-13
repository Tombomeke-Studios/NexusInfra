import { Link } from 'react-router-dom';
import { useEdition } from '../edition';

// The guide to adding nodes (#579): what the New node button does, the two ways
// NexusFleet logs in side by side, what a machine needs, several machines at once,
// and what to do when an install fails. The install dialog stays short and links
// here instead of explaining every choice in place.

const STEPS: Array<{ title: string; text: string }> = [
  { title: 'Check', text: 'NexusFleet logs in over SSH and checks the machine: Ubuntu, sudo, at least 2 GB free on /.' },
  { title: 'Docker', text: 'Installs Docker Engine. A Docker that was already there is kept as it is.' },
  { title: 'Agent', text: 'Registers the node here and starts its agent with this panel’s own secrets — nothing to copy by hand.' },
  { title: 'Healthy', text: 'Waits until the panel sees the node healthy and reaches its agent. Then it takes servers.' },
];

export function NodeGuide() {
  const { features } = useEdition();
  const available = features.includes('fleet-install');

  return (
    <div className="page page--medium guide">
      <p className="guide__crumb">
        <Link to="/">Overview</Link> / Guide
      </p>
      <h1>Adding nodes</h1>
      <p className="guide__lead">
        A node is a machine your servers run on. The <strong>New node</strong> button on the Overview turns a plain Ubuntu
        machine into one: NexusFleet connects over SSH and does the rest. It takes a few minutes per machine.
      </p>
      {!available && (
        <div className="guide__note">
          <strong>Not switched on here.</strong> Installing from the panel needs NexusFleet’s installer next to the panel — see{' '}
          <a href="#turn-on">switching it on</a>. Until then, New node only registers a machine you set up yourself.
        </div>
      )}

      <h2>What happens</h2>
      <ol className="guide-steps">
        {STEPS.map((s, i) => (
          <li key={s.title}>
            <span className="guide-steps__num" aria-hidden="true">{i + 1}</span>
            <strong>{s.title}</strong>
            <span>{s.text}</span>
          </li>
        ))}
      </ol>
      <p>Every step is shown in the dialog as it runs. If one fails, NexusFleet undoes what that install changed and says how to fix it.</p>

      <h2>Key or password?</h2>
      <p>
        NexusFleet needs to log in to the machine. There are two ways to let it in; both end the same way, with
        NexusFleet using its own key.
      </p>
      <div className="guide-compare">
        <section>
          <h3>SSH key</h3>
          <p className="guide-compare__when">For a machine you already use.</p>
          <dl>
            <dt>You do</dt>
            <dd>Log in to the machine once and paste the command the dialog shows. It adds NexusFleet’s public key to that user’s <span className="mono">authorized_keys</span>.</dd>
            <dt>NexusFleet</dt>
            <dd>Logs in with its key. Nothing secret is typed into the panel.</dd>
            <dt>Needs</dt>
            <dd>A user that may use <span className="mono">sudo</span>.</dd>
          </dl>
        </section>
        <section>
          <h3>Password</h3>
          <p className="guide-compare__when">For a machine you just installed.</p>
          <dl>
            <dt>You do</dt>
            <dd>Type the password of the user you created while installing Ubuntu. Nothing to do on the machine.</dd>
            <dt>NexusFleet</dt>
            <dd>Logs in once with the password, adds its own key, and lets that user use sudo without a password. After that it only uses the key.</dd>
            <dt>Needs</dt>
            <dd>Password logins over SSH allowed — Ubuntu Server allows them by default.</dd>
          </dl>
        </section>
      </div>
      <p className="subtle">
        Not sure? Use <strong>Password</strong> for a brand-new machine and <strong>SSH key</strong> for anything else — including a
        machine where password logins are switched off.
      </p>

      <h2>What a machine needs</h2>
      <ul className="guide-list">
        <li>Ubuntu, reachable over SSH from the machine the panel runs on (port 22 unless you say otherwise).</li>
        <li>A user that may use <span className="mono">sudo</span> — with <strong>Password</strong>, NexusFleet sets that up itself.</li>
        <li>At least 2 GB free on <span className="mono">/</span>, and a way out to the internet to download Docker.</li>
      </ul>

      <h2>Several machines at once</h2>
      <p>
        Choose <strong>Several</strong> in the dialog and put one machine per line — up to 10. A line may start with a user
        (<span className="mono">ubuntu@192.168.1.21</span>) and end with a name (<span className="mono">192.168.1.22 node-attic</span>);
        everything else on the form is shared. With <strong>SSH key</strong>, run the command on each machine first. The installer
        does one machine at a time, so the rest wait their turn; a machine that fails does not stop the others, and{' '}
        <strong>Try again</strong> takes just the ones that failed.
      </p>

      <h2>When an install fails</h2>
      <p>The dialog shows the step that failed and a line starting with <strong>Fix:</strong>. The usual ones:</p>
      <dl className="guide-faq">
        <dt>It cannot connect</dt>
        <dd>Check that the machine is on, that the address and SSH port are right, and that the port is open from the panel’s machine.</dd>
        <dt>It cannot log in</dt>
        <dd>With <strong>SSH key</strong>: the command was not run as the user you typed — run it again as that user. A freshly installed machine: choose <strong>Password</strong> instead.</dd>
        <dt>The user may not use sudo</dt>
        <dd>Choose <strong>Password</strong>: NexusFleet then sets sudo up itself. Or give the user sudo rights on the machine.</dd>
        <dt>Not enough disk space, or not Ubuntu</dt>
        <dd>Free up space on <span className="mono">/</span> (2 GB at least), or use an Ubuntu machine.</dd>
      </dl>
      <p>The full log is under <strong>Log</strong> in the dialog. Try again is safe: a step that is already in order is left alone.</p>

      <h2>What happens to your secrets</h2>
      <ul className="guide-list">
        <li>A password you type goes to the installer once and is never stored or logged.</li>
        <li>NexusFleet’s private key stays inside the installer; the panel only shows the public half.</li>
        <li>Each install acts with a short-lived token in your name, so the panel’s activity shows who added the node. It is revoked when the install ends.</li>
      </ul>

      <h2 id="turn-on">Switching it on</h2>
      <p>
        For whoever runs the panel: start the <span className="mono">fleet</span> profile of the compose bundle and set{' '}
        <span className="mono">FLEET_RUNNER_URL</span> for the orchestrator. The System page shows whether it is on. Step by step:{' '}
        <span className="mono">docs/images.md</span>, “Adding a machine”.
      </p>
    </div>
  );
}
