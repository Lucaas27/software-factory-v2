/** Off by default: work already done is kept unless the person says it is beyond fixing. */
export function StartOver({ checked, onChange }: { checked: boolean; onChange: (checked: boolean) => void }) {
  return (
    <label className="flex items-start gap-2 text-sm">
      <input type="checkbox" checked={checked} onChange={(event) => onChange(event.target.checked)} />
      <span>
        Start over. The agent does the work again instead of carrying on from what it saved. A pull request already open
        stays.
      </span>
    </label>
  );
}
