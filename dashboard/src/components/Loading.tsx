// "Loading…" as a line of quiet text where the content will appear. It used to be
// the `.empty` placeholder — a padded, centred block meant for "nothing here",
// which made a moment of waiting look like a large empty panel.
export function Loading({ label = 'Loading…' }: { label?: string }) {
  return (
    <p className="loading" role="status">
      {label}
    </p>
  );
}
