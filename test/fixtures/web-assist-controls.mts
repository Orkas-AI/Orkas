// Match the named controls offered by the two offline browser fixtures.
const fixtureControls = {
  Continue: /\[(e\d+) button "Continue"(?:\s|\])/,
  Draft: /\[(e\d+) input "Draft"(?:\s|\])/,
};

export function observedFixtureControl(observation: Record<string, unknown>, label: keyof typeof fixtureControls) {
  const { ok, page_id: pageId, text } = observation;
  if (ok !== true || typeof pageId !== 'string' || !pageId || typeof text !== 'string') return;
  const elementRef = fixtureControls[label].exec(text)?.[1];
  if (elementRef) return { pageId, elementRef };
}
