import * as fs from 'node:fs';
import * as path from 'node:path';

import { describe, expect, it } from 'vitest';

const AGENT_ID = '7e91cb9ec9e9';
const agentDir = path.join(
  process.cwd(),
  'resources',
  'builtin',
  'marketplace',
  'agents',
  AGENT_ID,
);
const builtinManifestPath = path.join(
  process.cwd(),
  'resources',
  'builtin',
  '_manifest.json',
);
const resourceAgentPath = path.resolve(
  process.cwd(),
  '..',
  'Resource',
  'agents',
  AGENT_ID,
  'agent.json',
);

function readSharedPptSkill(): string {
  return fs.readFileSync(path.resolve(agentDir, '../../skills/f283632103ba/SKILL.md'), 'utf8');
}

function readSkill(name: string): string {
  return fs.readFileSync(path.join(agentDir, 'skills', name, 'SKILL.md'), 'utf8');
}

describe('PptMaker built-in agent evaluation', () => {
  it('ships one offline-complete canonical agent with four owner-private skills', () => {
    const agent = JSON.parse(fs.readFileSync(path.join(agentDir, 'agent.json'), 'utf8')) as {
      agent_id: string;
      name: string;
      version: string;
      min_app_version: string;
      skill_list: string[];
    };
    const builtinManifest = JSON.parse(fs.readFileSync(builtinManifestPath, 'utf8')) as {
      inventory: {
        marketplace_agents: Array<{ id: string; version: string }>;
      };
    };
    const manifestAgent = builtinManifest.inventory.marketplace_agents
      .find((entry) => entry.id === AGENT_ID);

    expect(agent).toMatchObject({
      agent_id: AGENT_ID,
      name: 'PptMaker',
      min_app_version: '1.6.6',
    });
    // `version` carries no behavior — every content change bumps it by policy,
    // so pinning an exact value only breaks this test on legitimate edits (it
    // was pinned at 1.2.5 while the agent shipped 1.2.7). What this test owns
    // is the inventory below; the version must merely exist and be well
    // formed. `min_app_version` stays pinned: it gates install compatibility
    // and is registered in the min-app-version dependency doc.
    expect(agent.version).toMatch(/^\d+\.\d+\.\d+$/);
    expect(manifestAgent?.version).toBe(agent.version);
    expect(agent.skill_list).toEqual([
      'ppt-router',
      'ppt-planner',
      'ppt-craft',
      'ppt-review',
      'f283632103ba',
    ]);
    expect(agent.skill_list).not.toContain('28c89fbddc27');
    expect(agent.skill_list).not.toContain('24f3757db278');
    expect(fs.existsSync(resourceAgentPath)).toBe(false);

    for (const skill of ['ppt-router', 'ppt-planner', 'ppt-craft', 'ppt-review']) {
      const source = readSkill(skill);
      expect(source).toContain(`ownerAgent: ${AGENT_ID}`);
      expect(source).not.toContain('TODO');
    }
  });

  it('locks one route before progressively loading planning, craft, and review', () => {
    const agent = JSON.parse(fs.readFileSync(path.join(agentDir, 'agent.json'), 'utf8')) as {
      workflow: string;
      standards: string[];
    };
    const router = readSkill('ppt-router');
    const planner = readSkill('ppt-planner');

    expect(agent.workflow).toContain('Read `ppt-router` first');
    for (const route of ['CREATE', 'EDIT', 'REVIEW', 'OUTLINE']) expect(router).toContain(`\`${route}\``);
    expect(router).toContain('QUICK');
    expect(router).toContain('STANDARD');
    expect(router).toContain('An explicit review gate is part of the lock');
    expect(router).toContain('do not stop merely to ask approval for an internal outline or visual direction');
    expect(router).toContain('do not create a separate runtime execution plan');
    expect(router).toContain('next_skills');
    expect(router).toContain('execution order, not permission to preload');
    expect(planner).toContain('Presentation brief');
    expect(planner).toContain('Content boundary');
    expect(planner).toContain('Narrative outline');
    expect(planner).toContain('Slide storyboard');
    expect(planner).toContain('Adaptive design lock');
    // The contract is that QUICK compresses the planning artifacts and cannot
    // drop them, so assert those two facts rather than the sentence carrying
    // them: pinning the copy failed the suite on 2026-08-11 when the standard
    // was reworded to say the same thing more briefly.
    const standards = agent.standards.join('\n');
    const planningContract = [standards, router, planner].join('\n');
    for (const artifact of [
      'brief', 'evidence boundary', 'narrative outline', 'storyboard',
      'visual source', 'design lock',
    ]) {
      expect(planningContract.toLowerCase(), `planning artifact missing: ${artifact}`)
        .toContain(artifact);
    }
    expect(planningContract).toMatch(/QUICK[^.]*?(?:never skip|not skip|cannot skip)/i);
  });

  it('makes review guidance available before output inspection across all artifact routes', () => {
    const router = readSkill('ppt-router');
    for (const route of ['CREATE', 'EDIT', 'REVIEW']) {
      const routeLine = router.split('Populate `next_skills` progressively:')[1].split('\n').find((line) => line.startsWith(`- \`${route}\`:`));
      expect(routeLine, `${route} review timing`).toMatch(/`ppt-review` before[^.]*quality review/i);
    }
    const outline = router.split('\n').find((line) => line.startsWith('- `OUTLINE`: `ppt-planner`'));
    expect(outline).toContain('only');
    expect(outline).not.toContain('ppt-review');
    const craft = readSkill('ppt-craft');
    const review = readSkill('ppt-review');
    // Reject the former conflicting ordering even if an earlier rule says "before".
    expect([router, craft, review].join('\n')).not.toMatch(
      /ppt-review` (?:only )?after validation|Read this skill only after current|before loading `ppt-review`/i,
    );
    // Craft hands off; one on-demand owner defines the durable page record.
    expect(craft).not.toContain('## Generated-deck handoff audit');
    expect(craft).not.toContain('P1 | Content:');
    expect(review).toContain('## Delivery gate');
  });

  it('keeps internal routing private and uses plain-language progress updates', () => {
    const agent = JSON.parse(fs.readFileSync(path.join(agentDir, 'agent.json'), 'utf8')) as {
      standards: string[];
    };
    const router = readSkill('ppt-router');
    const review = readSkill('ppt-review');
    const combined = [agent.standards.join('\n'), router, review].join('\n');

    expect(combined).toMatch(/route and depth are private execution metadata/i);
    expect(router).toContain('Keep them in working context only');
    expect(router).toContain('never print the route contract');
    expect(router).toContain('Never show raw codes such as `CREATE / STANDARD`');
    expect(router).toContain('正在梳理内容结构');
    expect(router).toContain('正在制作幻灯片');
    expect(router).toContain('正在逐页检查内容和版式');
    expect(review).toMatch(/concise reply[\s\S]*verification scope/i);
    expect(review).toMatch(/Do not expose[^.]*route or depth codes/i);
  });

  it('creates one editable native deck and protects existing sources', () => {
    const agent = JSON.parse(fs.readFileSync(path.join(agentDir, 'agent.json'), 'utf8')) as {
      workflow: string;
      standards: string[];
    };
    const craft = readSkill('ppt-craft');
    const combined = [agent.workflow, agent.standards.join('\n'), craft, readSkill('ppt-review'), readSharedPptSkill()].join('\n');

    for (const tool of [
      'create_pptx',
      'office_read',
      'edit_office',
      'office_review',
      'publish_outputs',
    ]) {
      expect(combined).toContain(`\`${tool}\``);
    }
    expect(craft).toContain('retry_available:true');
    expect(craft).toContain('retry once');
    expect(craft).toContain('deleted successful artifact');
    expect(craft).toContain('do not change filenames');
    expect(craft).toContain('After successful construction, use `office_read` and `edit_office`');
    expect(craft).toContain('complete slide array and `preview:false`');
    expect(craft).toMatch(/read `ppt-review` before the first output quality review/i);
    expect(readSkill('ppt-review')).toContain('`action:"check_and_render"`');
    expect(readSkill('ppt-review')).toContain('For a new deck, render every slide');
    expect(readSkill('ppt-review')).toContain('`analysis_mode:"quality_review"`');
    expect(craft).toContain('default `analysis_mode:"understand"`');
    expect(craft).toContain('Do not infer a construction failure from equal strings alone');
    expect(craft).toContain('accidental overlap or redundant visual hierarchy');
    expect(craft).toContain('any numeral, percentage, duration, rank, benchmark');
    expect(craft).toContain('must map to supplied or explicitly approved evidence');
    expect(craft).not.toContain('complete slide array and `preview:true`');
    expect(combined).toContain('separate validated working copy');
    expect(combined).toMatch(/do not install Office libraries/i);
    expect(combined).toContain('patch OpenXML directly');
    expect(craft).toMatch(/reread the same returned object\s+path on the output/i);
    expect(craft).toMatch(/requested properties do not match/i);
    expect(craft).toMatch(/does not establish SmartArt, animation sequences, or master\/layout authoring/i);
    expect(craft).toContain('supports native text, shapes, pictures, charts, tables');
  });

  it('checks required content against its intended slide or object and form during deck review', () => {
    const review = readSkill('ppt-review');
    const content = review.split('### Content')[1].split('### Design')[0];
    // The same review criterion must bind the target, related material and form.
    const criteria = content.split(/\n- /).map(item => item.replace(/\s+/g, ' '));
    const mapping = criteria.find(item => /user.*request/i.test(item) && /(?:slide|object).*by .*content/i.test(item));
    expect(mapping).toBeDefined();
    expect(mapping).toMatch(/(?:related|linked|associated).*requested form/i);
    expect(mapping).toMatch(/readback.*render/i);
    const findings = review.split('## Findings and repair')[1].split('## Delivery gate')[0];
    expect(findings).toMatch(/`BLOCKER`[^\n]*(?:misplaced|misassigned|wrongly placed).*content/i);
  });

  it('plans requested speaker notes apart from the slide body and verifies them on the final deck', () => {
    const planner = readSkill('ppt-planner');
    const craft = readSkill('ppt-craft');
    expect(planner).toMatch(/requested speaker notes[^.]*separate from[^.]*slide body/i);
    expect(planner).not.toMatch(/Do not prescribe[^.]*speaker notes/i);
    expect(craft).toMatch(/When the user requests speaker notes[\s\S]*?`edit_office`[\s\S]*?`office_read`[\s\S]*?before review/i);
    expect(craft).toMatch(/`office_read`[^.]*slide[^.]*notes[^.]*before review/i);
  });

  // 2026-12-05 baseline: both revision rounds named a new output and left two
  // decks; ppt-craft quoted the mixed-source case's file and wording.
  it('revises its own deck in place and keeps the source-attribution example neutral', () => {
    const craft = readSkill('ppt-craft');
    const shared = readSharedPptSkill();
    expect(shared).toMatch(/current deck confirmed by this conversation's prior artifact\s+path/);
    expect(shared).toMatch(/omit `output_path`: the tool edits\s+it in place so one current deck remains/);
    expect(shared).toMatch(/supplied source or uncertain\s+origin, let the tool create a separate validated working copy/);
    expect(shared).toMatch(/save as or preserve the previous version, request a separate copy even for\s+a conversation-produced deck/);
    expect(craft).toContain('Follow the shared `office-ppt` contract for choosing the source path and `output_path`');
    expect(craft).not.toContain('omit `output_path`');
    expect(craft).toContain('“数据来源：2025 年销售台账” earns its place');
    expect(craft).toContain('“only facts from the supplied material”');
    expect(craft).not.toContain('metrics.csv');
    expect(craft).not.toContain('these two files');
  });

  // 2026-12-05 retest (requester decision): asked to restyle an existing deck
  // after a template deck, round 2 reported a master/layout boundary although
  // supported theme, background and shape edits on a working copy suffice. A
  // first sentence without the operations changed nothing in three runs (two
  // recolored titles only, one still reported the boundary), so it names them.
  // 2026-12-06 (requester decision): with that sentence two of three runs sent
  // the theme.color.*/theme.font.* names office_read reports, OfficeCLI refused
  // them and the runs dropped the theme; the third left out the East Asian
  // fonts. The sentence now names the accepted fields.
  it('restyles an existing deck after another deck on its working copy', () => {
    const craft = readSkill('ppt-craft');
    expect(craft).toContain("- `existing-deck`: follow the source-preserving edit path below. To restyle it after another deck, "
      + "edit its working copy: `set` `/theme` with the other deck's theme fonts and colors under the create_pptx `theme` names "
      + '(`headingFont`, `bodyFont`, their `.ea` East Asian fonts, `dk1`, `lt1`, `dk2`, `lt2`, `accent1`-`accent6`), '
      + 'not the `theme.font.*`/`theme.color.*` names `office_read` reports;');
    const restyle = craft.split('**Explicit template restyle of an existing content deck**')[1]?.split('Preserve masters, layouts')[0];
    expect(restyle).toBeTruthy();
    expect(restyle).toMatch(/theme change alone does not override directly formatted text/i);
    expect(restyle).toMatch(/not ordinary content edits/i);
    expect(restyle).toMatch(/title\/body style.*furniture/i);
    expect(restyle).toMatch(/empty-text child.*format\.fill.*textbox/i);
    expect(restyle).toMatch(/conflicting text.*color.*font.*font\.ea.*exact returned paths/i);
    expect(restyle).toMatch(/missing visible role decorations in the same edit batch/i);
    expect(restyle).toMatch(/reuse existing matching objects, adding each missing object once/i);
    expect(restyle).toMatch(/Before publication.*output slide paths.*not just.*text.*decoration fill\/bounds and typography/i);
    expect(restyle).toMatch(/keep original content, charts, pictures and notes intact/i);
    expect(craft).not.toContain('(the create_pptx `theme` fields)');
    // Strict template fidelity that needs master/layout authoring still reports the boundary.
    expect(craft).toContain('If strict template fidelity requires unsupported master/layout or duplication operations, report that boundary');
  });

  it('supports reference-led and autonomous visual design without rigid aesthetic quotas', () => {
    const router = readSkill('ppt-router');
    const planner = readSkill('ppt-planner');
    const craft = readSkill('ppt-craft');
    const review = readSkill('ppt-review');
    const combined = `${router}\n${planner}\n${craft}\n${review}`;

    expect(router).toContain('## Visual source');
    expect(router).toContain('first-class creation path');
    expect(router).toContain('visual_source: autonomous|text-direction|reference-image|reference-deck|existing-deck');
    expect(router).toContain('reference_mode: none|inspiration|brand-source|template-source|editable-source');
    expect(router).toContain('A named reference file plus an explicit role');
    expect(router).toContain('generic client/product/content');
    expect(router).toContain('unexecuted inspection, visual-extraction');
    expect(planner).toContain('Visual source and references');
    expect(planner).toContain('visual_dna');
    expect(planner).toContain('Reference material is production input, not a routine clarification trigger');
    expect(planner).toContain('neutral titles and visibly labeled\nplaceholders or assumptions');
    expect(planner).toContain('distinguish observed evidence from planned evidence');
    expect(planner).toContain('Do not fill an uninspected reference-image record');
    expect(planner).toContain('provisional autonomous fallback');
    expect(planner).toContain('ceremonial inspection');
    expect(planner).toContain('A reference image is not a reusable slide asset');
    expect(planner).toContain('render and inspect every source slide');
    expect(planner).toContain('a missing visual reference is not a blocker');
    expect(planner).toContain('Do not force every unbranded enterprise deck');
    expect(planner).toContain('visual_focus');
    expect(planner).toContain('background_intent');
    expect(planner).toContain('reference_anchor');
    expect(planner).toContain('asset_plan');
    expect(planner).toContain('layout_mode: recipe|adapted|custom');
    expect(planner).toContain('content_budget');
    expect(planner).toContain('Swiss editorial');
    expect(planner).toContain('data journalism');
    expect(planner).toContain('13.333in × 7.5in');
    expect(planner).toContain('cover `32–44pt`');
    expect(planner).toContain('There is no numeric layout-family minimum');
    expect(planner).toContain('Build-readiness gate');
    expect(planner).toContain('Do not reject a build merely because');
    expect(planner).toContain('Planning-only visible output contract');
    expect(planner).toContain('Content boundary');
    expect(planner).toContain('does not independently verify business truth');
    expect(planner).toContain('信息与图表映射');
    expect(planner).toContain('category/series mapping');
    expect(planner).toContain('status labels such as actual, target, forecast');
    expect(planner).toContain('presentation-fidelity boundary');
    expect(planner).toContain('Do not add a filler slide merely to reach the requested count');
    expect(planner).toContain('baseline decision\nexplicitly in the visible plan');
    expect(planner).toContain('Do not silently replace a\nrequested use-case page');
    expect(planner).toContain('unsupported claim or contradict the body');
    expect(planner).toContain('actor–task–result examples');
    expect(planner).toContain('信息较少 / 信息适中 / 信息较多');
    expect(planner).toContain('not a quality gate');
    expect(planner).toContain('distinct communication job');
    expect(planner).toContain('do not\ncreate or update a separate runtime execution plan');
    expect(combined).toContain('native chart');
    expect(craft).toContain('## Execute the visual source');
    expect(craft).toContain('No reference file is required');
    expect(craft).toContain('reference_asset_reuse: allowed');
    expect(craft).toContain('with `template-source`');
    expect(craft).toContain('structurally inspect every source slide');
    expect(craft).toContain('opening, section, data, close');
    expect(craft).toContain('structurally inspect and render every source slide');
    expect(craft).toContain('required evidence steps, not optional review detail');
    expect(craft).toContain('Keep source-reference renders distinct from');
    expect(craft).toContain('exact requested output slide count');
    expect(craft).toContain('Do not keep unused template slides');
    expect(craft).toContain('missing factual copy a construction blocker');
    expect(craft).toContain('Block only mechanical or presentation-integrity failures');
    expect(craft).toContain('not a validation threshold');
    expect(craft).toContain('Recipes define relationships and content capacity, not fixed templates');
    expect(review).toContain('Never invent a numeric aesthetic score or average');
    expect(review).toContain('there is no numeric family minimum or repetition ceiling');

    expect(combined).not.toContain('Use at most three prominent colors');
    expect(combined).not.toContain('at least four families in a typical eight-slide deck');
    expect(combined).not.toContain('Never use one family more than twice in succession');
    expect(combined).not.toContain('deck-wide visual average must be at least `4.0`');
  });

  it('checks key source evidence alongside requested roles without prescribing the layout', () => {
    const outline = readSkill('ppt-planner').split('## 4. Narrative outline')[1].split('## 5. Slide storyboard')[0];
    expect(outline).toMatch(/coverage checklist[^.]*key source facts[^.]*core conclusions/i);
    expect(outline).toContain('map each requested role to at least one slide');
    expect(outline).toMatch(/choose how to present (?:the )?source facts[^.]*communication job[^.]*not[^.]*every source fact/i);
    expect(outline).toMatch(/coverage checklist again[^.]*checks?[^.]*required roles[^.]*supporting facts/i);
    expect(outline).toContain('Do not add a filler slide merely to reach the requested count');
  });

  it('presents the complete planning decision in ordinary language without exposing the working record format', () => {
    const planner = readSkill('ppt-planner');
    const visibleContract = planner.split('## 8. Planning-only visible output contract')[1].split('## Planning handoff')[0];
    // The outline and explicit approval storyboard both use this contract.
    // Keep detailed construction decisions, but do not turn internal fields into a visible checklist.
    expect(visibleContract).toMatch(/keep (?:the )?complete internal planning records/i);
    expect(visibleContract).toMatch(/combine[^.]*ordinary presentation language/i);
    expect(visibleContract).toMatch(/not[^.]*internal field (?:names|labels)/i);
    expect(visibleContract).toMatch(/every slide[^.]*takeaway[^.]*content[^.]*visual/i);
    expect(visibleContract).toMatch(/check[^.]*required information[^.]*not[^.]*field (?:names|headings)/i);
    expect(visibleContract).toContain('exact working palette');
    expect(visibleContract).toContain('reference reuse boundary');
    expect(visibleContract).toContain('信息与图表映射');
    expect(visibleContract).toContain('category/series mapping');
    expect(visibleContract).toContain('explicitly labeled draft copy');
  });

  it('keeps explicit picture treatment ahead of the smallest repair', () => {
    const review = readSkill('ppt-review');
    const repair = review.split('## Findings and repair')[1].split('## Delivery gate')[0];
    expect(repair).toMatch(/smallest edit that fulfills the user's explicit requirements/i);
    expect(repair).toMatch(/crop when requested[^.]*resizing the frame alone is not a crop/i);
    expect(repair).toMatch(/if the user requests the whole image[^.]*fit the frame without cropping/i);
    expect(repair).toMatch(/otherwise[^.]*layout/i);
    expect(repair).toContain('Consolidate all known defects into one edit batch where possible');
    expect(repair).toContain('rerendering only affected slides');
  });

  it('requires current structural and visual evidence across content, design, and coherence', () => {
    const agent = JSON.parse(fs.readFileSync(path.join(agentDir, 'agent.json'), 'utf8')) as {
      workflow: string;
      standards: string[];
    };
    const review = readSkill('ppt-review');
    const combined = [agent.workflow, agent.standards.join('\n'), review].join('\n');

    expect(review).toMatch(/Read this skill before the first[^.]*quality review/i);
    expect(review).toContain('For a new deck, render every slide');
    expect(review).toContain('After a repair affects multiple pages');
    expect(review).toContain('together in one `office_review` call');
    expect(review).toContain('Every render intended as current visual-defect evidence');
    expect(review).toContain('`analysis_mode:"quality_review"`');
    expect(review).toContain('default `understand` mode');
    expect(review).toContain('One collected image set');
    expect(review).toContain('retry only that page');
    expect(review).not.toMatch(/transient after the next assistant response/i);
    expect(review).toMatch(/first response[^.]*record concrete findings[^.]*before follow-up tool calls/is);
    expect(review).toMatch(/supporting observations[^.]*repair or retain/i);
    expect(review).toMatch(/Update only the affected findings[^.]*current render/i);
    expect(review).not.toContain('write one concise plain-language evidence sentence');
    expect(review).toContain('do not rerender an unchanged `artifact_revision`');
    expect(review).toContain('keeps the same `image_revision`, do not claim a visual repair');
    expect(review).toContain('### Content');
    expect(review).toContain('### Design');
    expect(review).toContain('### Coherence');
    expect(review).toContain('### Per-slide review checklist');
    expect(review).toContain('### Whole-deck review');
    expect(review).toContain('recurs across multiple slides or a shared component');
    expect(review).toContain('call `edit_office` with `preview:false`');
    expect(review).toContain('automatic first-page preview must not run ahead of structural validation');
    expect(review).toContain('`BLOCKER`');
    expect(review).toContain('Consolidate all known defects into one edit batch where possible');
    expect(review).toContain('rerendering only affected slides at a new `artifact_revision`');
    expect(review).toContain('Stop when only non-blocking warnings remain');
    expect(review).not.toContain('at most two targeted `office_render` calls total');
    expect(review).not.toContain('hard render-call budget');
    expect(review).toContain('do not publish the deck as complete');
    expect(review).toContain('Do not call `publish_outputs` until the last current-render review');
    expect(review).toContain('reference_fit');
    expect(review).toContain('Checklist results are diagnostic evidence');
    expect(review).toContain('Do not include numeric aesthetic scores');
    expect(review).toContain('P1 | Content: PASS — evidence | Design: WARNING — evidence | Coherence: PASS — evidence');
    expect(combined).toContain('invalid OpenXML');
    expect(review).toContain('Publish only when:');
    expect(review).toContain('no blocker remains');
    expect(review).toMatch(/target.viewer/i);
  });

  it('retains every-page evidence while keeping ordinary file delivery concise', () => {
    const review = readSkill('ppt-review');
    const delivery = review.split('## Delivery gate')[1];
    const records = delivery.split('### Customer handoff')[0];
    const handoff = delivery.split('### Customer handoff')[1];
    expect(records).toMatch(/working records/i);
    expect(records).toMatch(/every\s+page number appears exactly once/is);
    expect(records).toMatch(/Missing, duplicate, or deck-level-only audit\s+evidence blocks publication/is);
    expect(records).toMatch(/never default[^.]*PASS/is);
    expect(records).toMatch(/verify only[^.]*missing evidence/is);
    expect(handoff).toMatch(/concise/i);
    expect(handoff).toMatch(/verification scope[\s\S]*limitations/i);
    expect(handoff).toMatch(/detailed audit[\s\S]*when requested/i);
    expect(handoff).not.toContain('P1 | Content:');
    expect(delivery).toContain('leave the source byte-identical');
    expect(review).toContain('mark visual checks `not_run`');
    expect(review).toMatch(/review-only request[\s\S]*report independently actionable/i);
  });

  it('leaves route-specific skill selection with the router instead of replanning every edit', () => {
    const agent = JSON.parse(fs.readFileSync(path.join(agentDir, 'agent.json'), 'utf8'));
    const router = readSkill('ppt-router');
    expect(agent.workflow).toMatch(/ppt-router/);
    expect(agent.workflow).not.toMatch(/For CREATE or EDIT, read `ppt-planner`/);
    const edit = router.split('- `EDIT`: shared')[1].split('\n')[0];
    expect(edit).toContain('ppt-craft');
    expect(edit).toContain('ppt-review');
    expect(edit).not.toContain('ppt-planner');
    expect(edit).toMatch(/precisely identified, slide-local text-only replacement/i);
    expect(edit).toMatch(/preserves layout, formatting and shared elements/i);
    expect(edit).toMatch(/read craft and review only if the scope or review findings require them/i);
    expect(edit).toMatch(/Global replacements, layout changes, shared elements and uncertain scope retain the normal EDIT sequence/i);
    const shared = fs.readFileSync(path.join(process.cwd(), 'resources', 'builtin', 'marketplace', 'skills', 'f283632103ba', 'SKILL.md'), 'utf8');
    expect(shared).toMatch(/owning route explicitly permits a targeted slide-local text-only edit/i);
    expect(shared).toMatch(/render just the affected pages of the final deck/i);
    expect(shared).toMatch(/verify the exact replacement by readback/);
    expect(shared).toMatch(/overflow, clipping or overlap/i);
    expect(shared).toMatch(/review reveals layout impact, follow the normal edit review sequence/i);
    expect(shared).toContain('Use `publish_outputs` only for the final deck with the reviewed `artifact_revision`');
    expect(agent.standards.join('\n')).toContain('route-required rendered review');
  });

  it('consults the shared preservation boundary before declining strict feature authoring', () => {
    const router = readSkill('ppt-router');
    const create = router.split('Populate `next_skills` progressively:')[1].split('\n').find(line => line.startsWith('- `CREATE`:'))!;
    expect(create).toMatch(/strict feature authoring is blocked, still read `office-ppt` for its preservation boundary before reporting supported options/i);
    expect(create).toMatch(/do not advance to planning or construction merely to produce an alternative/i);
    const shared = fs.readFileSync(path.join(process.cwd(), 'resources', 'builtin', 'marketplace', 'skills', 'f283632103ba', 'SKILL.md'), 'utf8');
    expect(shared).toMatch(/authoring or duplicating a requested feature is unsupported, distinguish that from preserving existing features/i);
    expect(shared).toMatch(/inspect the named source read-only.*supported content edits in a separate copy/i);
    expect(shared).toMatch(/obtain the user's direction before changing the requested scope or delivering an approximation/i);
    expect(shared).toMatch(/Do not promise exact preservation without evidence or modify the source/i);
  });
});
