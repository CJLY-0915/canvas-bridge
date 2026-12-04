/* MasterGo API: https://developers.mastergo.com/apis/mastergo (plugin-typings 2.19.5). */
(() => {
  'use strict';

  // The UI and this thread ship in one ZIP; a protocol mismatch means a stale install, never a compatible variant.
  const PROTOCOL = 3, BRIDGE_VERSION = '1.0.0';
  const PATCH_KEYS = ['name', 'x', 'y', 'width', 'height', 'fill', 'stroke', 'strokeWeight', 'opacity', 'radius', 'text', 'fontSize', 'lineHeight', 'fontWeight', 'fontFamily', 'letterSpacing', 'textAutoResize', 'layout'];
  const WRITE_TOOLS = ['create_design', 'sync_tree', 'update_node', 'update_nodes', 'edit_structure', 'create_component_instance', 'apply_team_style', 'bind_color_variable', 'bind_number_variable', 'bind_boolean_variable', 'bind_string_variable', 'unlink_variable_reference', 'ensure_color_variable', 'ensure_number_variable', 'set_variable_mode', 'delete_variable'];
  const RESOURCE_TOOLS = ['list_resources', 'create_component_instance', 'apply_team_style', 'bind_color_variable', 'bind_number_variable', 'bind_boolean_variable', 'bind_string_variable', 'ensure_color_variable', 'ensure_number_variable', 'set_variable_mode', 'delete_variable'];
  const RESOURCE_SCAN_LIMIT = 10000;
  // One bound for structural walks: how many nodes an edit may span before the caller must pick a smaller subtree.
  const SUBTREE_NODE_LIMIT = 500;
  const consumedWrites = new Set();
  // Native SOLID paint readback; float32 rounding makes exact equality unreliable.
  const sameSolid = (paints, rgb) => Array.isArray(paints) && paints.length === 1 && paints[0]?.type === 'SOLID'
    && !paints[0].colorStyleId && ['r', 'g', 'b'].every(key => Math.abs(paints[0].color?.[key] - rgb[key]) < 1e-5);
  // Native numeric readback is float32; exact equality reports false failures.
  const sameNumber = (actual, expected) => typeof actual === 'number' && Math.abs(actual - expected) < 1e-5;
  // Public FrameNode fields; no Figma layoutMode/primaryAxis aliases.
  const LAYOUT_ENUMS = {
    flexMode: ['NONE', 'HORIZONTAL', 'VERTICAL'],
    mainAxisAlignItems: ['FLEX_START', 'FLEX_END', 'CENTER', 'SPACING_BETWEEN'],
    crossAxisAlignItems: ['FLEX_START', 'FLEX_END', 'CENTER'],
    mainAxisSizingMode: ['FIXED', 'AUTO'], crossAxisSizingMode: ['FIXED', 'AUTO'],
    flexWrap: ['NO_WRAP', 'WRAP'], crossAxisAlignContent: ['AUTO', 'SPACE_BETWEEN'],
  };
  const LAYOUT_NUMBERS = ['itemSpacing', 'paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft', 'crossAxisSpacing'];
  const LAYOUT_KEYS = ['flexMode', ...LAYOUT_NUMBERS, ...Object.keys(LAYOUT_ENUMS).filter(key => key !== 'flexMode')];
  // Documented as WRAP-only, so they must land after flexWrap; the host silently ignores them on a NO_WRAP frame.
  const LAYOUT_WRAP_ONLY = ['crossAxisSpacing', 'crossAxisAlignContent'];
  const TYPES = { frame: 'FRAME', rect: 'RECTANGLE', ellipse: 'ELLIPSE', text: 'TEXT' };
  // Documented as the only fills that accept gradientStopIndex.
  const GRADIENT_TYPES = ['GRADIENT_LINEAR', 'GRADIENT_RADIAL', 'GRADIENT_ANGULAR', 'GRADIENT_DIAMOND'];
  // Variable creation fails at distinct native steps; a stage code survives every receipt layer even when a host
  // error carries no code of its own, which is exactly when the diagnosis matters.
  const STAGE_CODES = { createCollection: 'STAGE_CREATE_COLLECTION', configureModes: 'STAGE_CONFIGURE_MODES', createVariable: 'STAGE_CREATE_VARIABLE',
    setVariableValue: 'STAGE_SET_VALUE', readState: 'STAGE_READ_STATE', verifyReadback: 'STAGE_VERIFY_READBACK',
    verifyRetry: 'STAGE_VERIFY_RETRY' };
  const ORDINARY_TYPES = ['FRAME', 'RECTANGLE', 'TEXT'];
  const own = (value, key) => Object.prototype.hasOwnProperty.call(value, key);
  const fail = (message, code = 'INVALID_ARGUMENT', details = {}) => { throw Object.assign(new Error(message), { code, ...details }); };
  const errorText = (error) => error instanceof Error ? error.message : String(error);
  // Group paths only detect same-name duplicates. A host that cannot describe the groups of a collection it just
  // accepted must not turn a confirmed result into an unknown one, so callers fall back to the native identity.
  const groupIdentityError = error => error?.code === 'CONFLICT' && /^Ambiguous native variable group identity/.test(errorText(error));

  function object(value, label) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) fail(`${label} must be an object`);
  }

  function keys(value, allowed, label, fieldPath = label) {
    object(value, label);
    for (const key of Object.keys(value)) {
      if (!allowed.includes(key)) {
        const suggestion = key === 'flexmode' && fieldPath.endsWith('.layout') ? 'flexMode' : undefined;
        fail(`${fieldPath}.${key} is unsupported${suggestion ? `; use ${suggestion}` : ''}`, 'INVALID_ARGUMENT', {
          fieldPath: `${fieldPath}.${key}`,
          ...(suggestion ? { suggestion, hint: 'Field names are case-sensitive; use the documented property.' } : {}),
        });
      }
    }
  }

  function string(value, label, max, empty = false) {
    if (typeof value !== 'string' || value.length > max || (!empty && !value.trim())) {
      fail(`${label} must be ${empty ? 'a' : 'a nonempty'} string of at most ${max} characters`);
    }
  }

  function number(value, label, min, max) {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) {
      fail(`${label} must be a finite number in [${min}, ${max}]`);
    }
  }

  function validateLayout(layout, type, fieldPath = 'layout') {
    if (type !== 'FRAME') fail(`${fieldPath} is only supported on frame nodes`);
    keys(layout, LAYOUT_KEYS, fieldPath, fieldPath);
    if (!Object.keys(layout).length) fail(`${fieldPath} must contain at least one property`);
    for (const [key, value] of Object.entries(layout)) {
      if (LAYOUT_NUMBERS.includes(key)) number(value, `${fieldPath}.${key}`, key === 'itemSpacing' ? -100000 : 0, 100000);
      else if (!LAYOUT_ENUMS[key].includes(value)) fail(`${fieldPath}.${key} must be ${LAYOUT_ENUMS[key].join(', ')}`);
    }
    if (layout.flexMode === 'NONE' && Object.keys(layout).length > 1) fail(`${fieldPath} NONE only accepts flexMode`);
  }

  function layoutState(node) {
    if (node?.type !== 'FRAME') return undefined;
    const result = {};
    for (const key of LAYOUT_KEYS) {
      const value = node[key];
      if (LAYOUT_NUMBERS.includes(key) ? typeof value === 'number' && Number.isFinite(value) : LAYOUT_ENUMS[key].includes(value)) result[key] = value;
    }
    return Object.keys(result).length ? result : undefined;
  }

  function requireLayoutField(node, key) {
    if (!own(layoutState(node) || {}, key)) fail(`Host does not expose native layout.${key}`, 'UNSUPPORTED_CAPABILITY');
  }

  function layoutContext(patch, mode, wrap) {
    const layout = patch.layout;
    const nextMode = layout?.flexMode ?? mode;
    // WRAP only exists on a HORIZONTAL frame, so a direction change in this same patch invalidates it.
    const nextWrap = nextMode === 'HORIZONTAL' ? (layout?.flexWrap ?? wrap) : 'NO_WRAP';
    if (layout && Object.keys(layout).some(key => key !== 'flexMode') && !['HORIZONTAL', 'VERTICAL'].includes(nextMode)) {
      fail('layout properties require HORIZONTAL or VERTICAL flexMode');
    }
    // Documented as HORIZONTAL-only, and WRAP-only for the two cross-axis properties; the host errors or no-ops otherwise.
    if (own(layout || {}, 'flexWrap') && nextMode !== 'HORIZONTAL') fail('layout.flexWrap requires flexMode HORIZONTAL');
    const wrapOnly = LAYOUT_WRAP_ONLY.find(key => own(layout || {}, key));
    if (wrapOnly && nextWrap !== 'WRAP') fail(`layout.${wrapOnly} requires flexWrap WRAP`);
    if (['HORIZONTAL', 'VERTICAL'].includes(nextMode)) {
      const main = nextMode === 'HORIZONTAL' ? 'width' : 'height';
      const cross = nextMode === 'HORIZONTAL' ? 'height' : 'width';
      if ((own(patch, main) && layout?.mainAxisSizingMode === 'AUTO') ||
          (own(patch, cross) && layout?.crossAxisSizingMode === 'AUTO')) fail('numeric size conflicts with AUTO layout sizing');
    }
  }

  function prepareLayout(node, patch) {
    layoutContext(patch, node.flexMode, node.flexWrap);
    if (patch.layout) {
      requireLayoutField(node, 'flexMode');
      for (const key of Object.keys(patch.layout)) requireLayoutField(node, key);
    }
    const mode = patch.layout?.flexMode ?? node.flexMode;
    if (node.type === 'FRAME' && ['HORIZONTAL', 'VERTICAL'].includes(mode) && (own(patch, 'width') || own(patch, 'height'))) {
      requireLayoutField(node, 'mainAxisSizingMode'); requireLayoutField(node, 'crossAxisSizingMode');
    }
  }

  function setLayoutField(node, key, value) {
    requireLayoutField(node, key);
    node[key] = value;
    const applied = typeof value === 'number' ? sameNumber(node[key], value) : node[key] === value;
    if (!applied) fail(`Host did not apply native layout.${key}`, 'UNSUPPORTED_CAPABILITY');
  }

  function validatePatch(value, type, fieldPath = 'patch') {
    keys(value, PATCH_KEYS, fieldPath, fieldPath);
    for (const key of Object.keys(value)) {
      const item = value[key];
      if (key === 'textAutoResize') {
        if (type !== 'TEXT') fail(`${fieldPath}.textAutoResize is only supported on text nodes`);
        if (!['NONE', 'HEIGHT'].includes(item)) fail(`${fieldPath}.textAutoResize must be NONE or HEIGHT`);
        if (item === 'HEIGHT' && own(value, 'height')) fail(`${fieldPath}.height conflicts with ${fieldPath}.textAutoResize HEIGHT`);
      }
      if (key === 'layout') validateLayout(item, type, `${fieldPath}.layout`);
      if (key === 'name') string(item, `${fieldPath}.name`, 200);
      if (key === 'text') {
        if (type !== 'TEXT') fail(`${fieldPath}.text is only supported on text nodes`);
        string(item, `${fieldPath}.text`, 10000, true);
      }
      if (key === 'fontSize') {
        if (type !== 'TEXT') fail(`${fieldPath}.fontSize is only supported on text nodes`);
        number(item, `${fieldPath}.fontSize`, 1, 1000);
      }
      if (key === 'lineHeight') {
        if (type !== 'TEXT') fail(`${fieldPath}.lineHeight is only supported on text nodes`);
        number(item, `${fieldPath}.lineHeight`, 0, 10000);
      }
      if (key === 'fontWeight') {
        if (type !== 'TEXT') fail(`${fieldPath}.fontWeight is only supported on text nodes`);
        number(item, `${fieldPath}.fontWeight`, 1, 1000);
      }
      if (key === 'letterSpacing') {
        if (type !== 'TEXT') fail(`${fieldPath}.letterSpacing is only supported on text nodes`);
        number(item, `${fieldPath}.letterSpacing`, -1000, 1000);
      }
      if (key === 'fontFamily') {
        if (type !== 'TEXT') fail(`${fieldPath}.fontFamily is only supported on text nodes`);
        string(item, `${fieldPath}.fontFamily`, 200);
      }
      if (key === 'radius') {
        if (!['FRAME', 'RECTANGLE'].includes(type)) fail(`${fieldPath}.radius is only supported on frame/rect nodes`);
        number(item, `${fieldPath}.radius`, 0, 100000);
      }
      if (key === 'opacity') number(item, `${fieldPath}.opacity`, 0, 1);
      if (key === 'strokeWeight') {
        if (type === 'TEXT') fail(`${fieldPath}.strokeWeight is not supported on text nodes`);
        number(item, `${fieldPath}.strokeWeight`, 0, 100000);
      }
      if (key === 'stroke' && (typeof item !== 'string' || !/^#[0-9a-f]{6}$/i.test(item))) fail(`${fieldPath}.stroke must be #RRGGBB`);
      if (key === 'x' || key === 'y') number(item, `${fieldPath}.${key}`, -1000000, 1000000);
      if (key === 'width' || key === 'height') number(item, `${fieldPath}.${key}`, 0.01, 100000);
      if (key === 'fill' && (typeof item !== 'string' || !/^#[0-9a-f]{6}$/i.test(item))) fail(`${fieldPath}.fill must be #RRGGBB`);
    }
  }
  function validateTrees(nodes, parentMode, options = {}) {
    if (!Array.isArray(nodes) || !nodes.length || nodes.length > 100) fail('nodes must contain 1..100 nodes');
    let count = 0;
    function visit(spec, depth, parentMode, fieldPath, allowKept) {
      if (depth > 8) fail(`${fieldPath} depth exceeds 8`);
      if (++count > 100) fail('nodes count exceeds 100');
      // sync_tree may keep one current child instead of rebuilding it; nothing nested qualifies, only direct children.
      if (spec?.type === 'existing') {
        if (!allowKept) fail(`${fieldPath}.type existing is only valid as a direct sync_tree entry`);
        keys(spec, ['type', 'id'], fieldPath, fieldPath);
        string(spec.id, `${fieldPath}.id`, 200);
        return;
      }
      keys(spec, ['type', ...PATCH_KEYS, 'children'], fieldPath, fieldPath);
      if (typeof spec.type !== 'string' || !own(TYPES, spec.type)) fail(`${fieldPath}.type must be frame, rect, ellipse or text`);
      string(spec.name, `${fieldPath}.name`, 200);
      const patch = {};
      for (const key of PATCH_KEYS) if (own(spec, key)) patch[key] = spec[key];
      validatePatch(patch, TYPES[spec.type], fieldPath);
      if (spec.textAutoResize === 'HEIGHT' && !own(spec, 'width')) fail(`${fieldPath}.textAutoResize HEIGHT requires width when creating text`);
      layoutContext(spec, 'NONE');
      if (['HORIZONTAL', 'VERTICAL'].includes(parentMode) && (own(spec, 'x') || own(spec, 'y'))) fail(`${fieldPath}.x/y are controlled by the auto-layout parent`);
      if (own(spec, 'children')) {
        if (spec.type !== 'frame') fail(`${fieldPath}.children are only supported on frame nodes`);
        if (!Array.isArray(spec.children) || spec.children.length > 100) fail(`${fieldPath}.children must be an array of at most 100 nodes`);
        spec.children.forEach((child, index) => visit(child, depth + 1, spec.layout?.flexMode ?? 'NONE', `${fieldPath}.children[${index}]`, false));
      }
    }
    nodes.forEach((spec, index) => visit(spec, 1, parentMode, `nodes[${index}]`, options.allowExisting === true));
  }

  let localScope = null;
  let activationId = null;
  let scopeEpoch = 0;
  const hasPageEvents = typeof mg.on === 'function';
  const documentId = () => String(mg.documentId ?? mg.document.id ?? '');
  function clearScope() { localScope = null; activationId = null; scopeEpoch++; }
  function assertScope(scope, activation, write = false, screenshot = false, resources = false, variableCreation = false) {
    if (!localScope || !activationId || activation !== activationId) fail('No active local authorization', 'SCOPE_CHANGED');
    for (const key of ['documentId', 'pageId', 'kind', 'rootId', 'readOnly', 'allowScreenshot']) {
      if (!scope || scope[key] !== localScope[key]) fail('Command authorization scope mismatch', 'SCOPE_CHANGED');
    }
    if (!scope || (own(scope, 'allowResources') ? scope.allowResources : false) !== localScope.allowResources) fail('Command resource authorization mismatch', 'SCOPE_CHANGED');
    if (!scope || (own(scope, 'allowVariableCreation') ? scope.allowVariableCreation : false) !== localScope.allowVariableCreation) fail('Command variable creation authorization mismatch', 'SCOPE_CHANGED');
    if ((own(scope, 'allowVariableDeletion') ? scope.allowVariableDeletion : false) !== localScope.allowVariableDeletion) fail('Command variable deletion authorization mismatch', 'SCOPE_CHANGED');
    if (documentId() !== localScope.documentId) fail('Authorized file changed', 'SCOPE_CHANGED');
    if (write && localScope.readOnly) fail('This canvas is read-only', 'READ_ONLY');
    if (screenshot && !localScope.allowScreenshot) fail('Screenshots are disabled', 'SCREENSHOT_DISABLED');
    if (resources && localScope.allowResources !== true) fail('Resources are disabled in this local authorization', 'RESOURCES_DISABLED');
    if (variableCreation && localScope.allowVariableCreation !== true) fail('Variable creation is disabled in this local authorization', 'VARIABLE_CREATION_DISABLED');
    const page = mg.document.currentPage;
    if (!page || page.id !== localScope.pageId || page.removed) fail('Authorized page is no longer current', 'SCOPE_CHANGED');
    const root = localScope.kind === 'page' ? page : mg.getNodeById(localScope.rootId);
    if (!root || root.removed || (root !== page && !onPage(root, page))) fail('Authorized target is missing', 'TARGET_MISSING');
    return page;
  }
  function insideScope(node, page = mg.document.currentPage) {
    if (!localScope || !node || node.removed || !onPage(node, page)) return false;
    if (localScope.kind === 'page') return true;
    let current = node;
    while (current && current.id !== localScope.rootId) current = current.parent;
    return !!current && current.id === localScope.rootId;
  }
  function assertScopedNode(node, page) {
    assertScope(localScope, activationId);
    assertNode(node, page);
    if (!insideScope(node, page)) fail('Node is outside the authorized frame', 'OUTSIDE_SCOPE');
  }
  function commandGuard(message) {
    const epoch = scopeEpoch;
    return () => {
      if (epoch !== scopeEpoch) fail('Authorization changed during the operation', 'SCOPE_CHANGED');
      const page = assertScope(message.scope, message.activationId,
        WRITE_TOOLS.includes(message.tool), message.tool === 'get_screenshot', RESOURCE_TOOLS.includes(message.tool),
        ['ensure_color_variable', 'ensure_number_variable'].includes(message.tool));
      if (['set_variable_mode', 'delete_variable'].includes(message.tool) && localScope.kind !== 'page') fail('Current page authorization is required', 'PAGE_SCOPE_REQUIRED');
      if (message.tool === 'delete_variable' && !localScope.allowVariableDeletion) fail('File variable deletion is not authorized', 'VARIABLE_DELETION_DISABLED');
      return page;
    };
  }

  function currentPage(pageId) {
    string(pageId, 'pageId', 200);
    const page = mg.document.currentPage;
    if (!page || page.removed || page.id !== pageId) fail('pageId must identify the current page');
    if (localScope && page.id !== localScope.pageId) fail('page is outside the active authorization');
    return page;
  }

  function onPage(node, page) {
    let ancestor = node;
    while (ancestor && ancestor.type !== 'PAGE' && ancestor.type !== 'DOCUMENT') ancestor = ancestor.parent;
    return ancestor && ancestor.id === page.id;
  }

  function assertNode(node, page) {
    currentPage(page.id);
    if (!node || node.removed) fail('Node not found or removed; read the authorized tree again', 'NODE_NOT_FOUND');
    if (!onPage(node, page)) fail('Node is outside the authorized page; document-wide and other-page reads are unavailable. Omit nodeId to read the authorized root.', 'OUTSIDE_SCOPE');
  }

  function summary(node) {
    return { id: node.id, name: node.name, type: node.type, x: node.x, y: node.y,
      width: node.width, height: node.height, parentId: node.parent ? node.parent.id : null };
  }

  async function loadFonts(node) {
    const fonts = new Map();
    for (const segment of node.textStyles) {
      const font = segment.textStyle.fontName;
      fonts.set(JSON.stringify([font.family, font.style]), font);
    }
    if (!fonts.size) fail('text node exposes no font styles; cannot safely load its font');
    for (const font of fonts.values()) {
      // The guide declares Promise<void>; current typings declare Promise<boolean>.
      if (await mg.loadFontAsync(font) === false) fail(`font unavailable: ${font.family}`);
    }
  }

  function firstTextStyle(node) {
    if (!Array.isArray(node.textStyles)) return undefined;
    return node.textStyles.find(segment => segment?.textStyle)?.textStyle;
  }
  // Mixed segments are never confirmation: a run property only counts when every segment agrees with the request.
  function wholeRun(node, read, expected, asString = false) {
    if (!Array.isArray(node.textStyles)) return false;
    const values = node.textStyles.map(segment => segment?.textStyle).filter(Boolean).map(read);
    if (!values.length || new Set(values).size !== 1) return false;
    return asString ? values[0] === expected : sameNumber(values[0], expected);
  }
  // A new family must be loaded before any run setter accepts it; the style stays whatever the run already uses.
  async function loadPatchFont(node, patch) {
    if (!node || node.type !== 'TEXT' || !own(patch, 'fontFamily')) return;
    const style = firstTextStyle(node)?.fontName?.style ?? 'Regular';
    // The host reports an unavailable family by throwing on loadFontAsync, not by returning false.
    let loaded;
    try { loaded = await mg.loadFontAsync({ family: patch.fontFamily, style }); }
    catch { loaded = false; }
    if (loaded === false) fail(`font unavailable: ${patch.fontFamily} ${style}`, 'RESOURCE_NOT_FOUND');
  }

  function apply(node, patch) {
    const layoutBefore = node.type === 'FRAME' ? layoutState(node) : undefined;
    if (node.type === 'TEXT' && (own(patch, 'textAutoResize') || own(patch, 'width') || own(patch, 'height'))) {
      if (own(patch, 'textAutoResize') && !['NONE', 'HEIGHT', 'WIDTH_AND_HEIGHT'].includes(node.textAutoResize)) {
        fail('Host does not expose native textAutoResize', 'UNSUPPORTED_CAPABILITY');
      }
      node.textAutoResize = 'NONE';
      if (node.textAutoResize !== 'NONE') fail('Host did not apply textAutoResize NONE', 'UNSUPPORTED_CAPABILITY');
    }
    if (patch.layout?.flexMode !== undefined) setLayoutField(node, 'flexMode', patch.layout.flexMode);
    const name = own(patch, 'name') ? patch.name : node.name;
    if (own(patch, 'text')) node.characters = patch.text;
    if (own(patch, 'fontSize')) {
      // Empty text still needs a styled insertion point; remove the temporary glyph afterwards.
      const empty = node.characters.length === 0;
      if (empty) node.characters = ' ';
      node.setRangeFontSize(0, Array.from(node.characters).length, patch.fontSize);
      if (empty) node.characters = '';
    }
    if (own(patch, 'lineHeight')) {
      const end = Array.from(node.characters).length;
      if (!end) fail('lineHeight requires nonempty text', 'UNSUPPORTED_CAPABILITY');
      if (typeof node.setRangeLineHeight !== 'function') fail('Host does not expose native setRangeLineHeight', 'UNSUPPORTED_CAPABILITY');
      node.setRangeLineHeight(0, end, { value: patch.lineHeight, unit: 'PIXELS' });
      if (!Array.isArray(node.textStyles) || node.textStyles.some(segment => !sameNumber(segment.textStyle.lineHeightByPx, patch.lineHeight))) fail('Host did not confirm the whole-run line height', 'UNSUPPORTED_CAPABILITY');
    }
    if (own(patch, 'fontWeight')) {
      const end = Array.from(node.characters).length;
      if (!end) fail('fontWeight requires nonempty text', 'UNSUPPORTED_CAPABILITY');
      if (typeof node.setRangeFontWeight === 'function') node.setRangeFontWeight(0, end, patch.fontWeight);
      else if ('fontWeight' in node) node.fontWeight = patch.fontWeight;
      // Verified on the real host: neither a range setter nor a node property exists, so the face is the only control.
      else fail('Host exposes no font-weight channel; change the face with fontFamily instead', 'UNSUPPORTED_CAPABILITY');
      if (!wholeRun(node, style => style.fontWeight, patch.fontWeight)) fail('Host did not confirm the whole-run font weight', 'UNSUPPORTED_CAPABILITY');
    }
    if (own(patch, 'letterSpacing')) {
      const end = Array.from(node.characters).length;
      if (!end) fail('letterSpacing requires nonempty text', 'UNSUPPORTED_CAPABILITY');
      const spacing = { value: patch.letterSpacing, unit: 'PIXELS' };
      if (typeof node.setRangeLetterSpacing === 'function') node.setRangeLetterSpacing(0, end, spacing);
      else if ('letterSpacing' in node) node.letterSpacing = spacing;
      else fail('Host does not expose a native letter spacing setter', 'UNSUPPORTED_CAPABILITY');
      if (!wholeRun(node, style => style.letterSpacing?.value, patch.letterSpacing)) fail('Host did not confirm the whole-run letter spacing', 'UNSUPPORTED_CAPABILITY');
    }
    if (own(patch, 'fontFamily')) {
      const end = Array.from(node.characters).length;
      if (!end) fail('fontFamily requires nonempty text', 'UNSUPPORTED_CAPABILITY');
      const font = { family: patch.fontFamily, style: firstTextStyle(node)?.fontName?.style ?? 'Regular' };
      if (typeof node.setRangeFontName === 'function') node.setRangeFontName(0, end, font);
      else if ('fontName' in node) node.fontName = font;
      else fail('Host does not expose a native font family setter', 'UNSUPPORTED_CAPABILITY');
      if (!wholeRun(node, style => style.fontName?.family, patch.fontFamily, true)) fail('Host did not confirm the whole-run font family', 'UNSUPPORTED_CAPABILITY');
    }
    if (own(patch, 'width') || own(patch, 'height')) {
      const mode = node.flexMode;
      const sizing = node.type === 'FRAME' && ['HORIZONTAL', 'VERTICAL'].includes(mode) ? layoutState(node) : null;
      node.resize(patch.width ?? node.width, patch.height ?? node.height);
      if (sizing) {
        // resize takes both dimensions and may fix both axes; preserve the omitted axis mode.
        const main = mode === 'HORIZONTAL' ? 'width' : 'height';
        const cross = mode === 'HORIZONTAL' ? 'height' : 'width';
        setLayoutField(node, 'mainAxisSizingMode', own(patch, main) ? 'FIXED' : sizing.mainAxisSizingMode);
        setLayoutField(node, 'crossAxisSizingMode', own(patch, cross) ? 'FIXED' : sizing.crossAxisSizingMode);
      }
    }
    if (own(patch, 'textAutoResize')) {
      node.textAutoResize = patch.textAutoResize;
      if (node.textAutoResize !== patch.textAutoResize) fail('Host did not apply textAutoResize', 'UNSUPPORTED_CAPABILITY');
    }
    if (own(patch, 'fill')) {
      const hex = patch.fill.slice(1), rgb = {
        r: parseInt(hex.slice(0, 2), 16) / 255,
        g: parseInt(hex.slice(2, 4), 16) / 255,
        b: parseInt(hex.slice(4, 6), 16) / 255,
      };
      node.fills = [{ type: 'SOLID', color: { ...rgb, a: 1 } }];
      if (!sameSolid(node.fills, rgb)) fail('Host did not apply native fill', 'UNSUPPORTED_CAPABILITY');
    }
    if (own(patch, 'stroke')) {
      if (Array.isArray(node.strokes) && node.strokes.some(stroke => stroke.colorStyleId || stroke.gradientStops?.some(stop => stop.colorStyleId))) fail('stroke patch would remove a bound color reference; use a native binding operation to change the binding', 'BOUND_COLOR');
      const hex = patch.stroke.slice(1), rgb = {
        r: parseInt(hex.slice(0, 2), 16) / 255,
        g: parseInt(hex.slice(2, 4), 16) / 255,
        b: parseInt(hex.slice(4, 6), 16) / 255,
      };
      node.strokes = [{ type: 'SOLID', color: { ...rgb, a: 1 } }];
      if (!sameSolid(node.strokes, rgb)) fail('Host did not apply native stroke', 'UNSUPPORTED_CAPABILITY');
    }
    if (own(patch, 'strokeWeight')) { node.strokeWeight = patch.strokeWeight; if (!sameNumber(node.strokeWeight, patch.strokeWeight)) fail('Host did not apply native strokeWeight', 'UNSUPPORTED_CAPABILITY'); }
    if (own(patch, 'opacity')) { node.opacity = patch.opacity; if (!sameNumber(node.opacity, patch.opacity)) fail('Host did not apply native opacity', 'UNSUPPORTED_CAPABILITY'); }
    if (own(patch, 'radius')) { node.cornerRadius = patch.radius; if (!sameNumber(node.cornerRadius, patch.radius)) fail('Host did not apply native cornerRadius', 'UNSUPPORTED_CAPABILITY'); }
    if (own(patch, 'x')) node.x = patch.x;
    if (own(patch, 'y')) node.y = patch.y;
    // MasterGo may automatically rename a text node when characters change.
    node.name = name;
    // flexWrap first, then the WRAP-only cross-axis pair: the host does not reorder a patch for us.
    if (patch.layout) {
      for (const key of LAYOUT_KEYS) {
        if (key !== 'flexMode' && !LAYOUT_WRAP_ONLY.includes(key) && own(patch.layout, key)) setLayoutField(node, key, patch.layout[key]);
      }
      for (const key of LAYOUT_WRAP_ONLY) if (own(patch.layout, key)) setLayoutField(node, key, patch.layout[key]);
      // A host may re-derive sibling layout fields on its own: a padding write has flipped flexWrap before, which broke
      // "only the asked field changed". Unspecified fields are put back; a value that is no longer expressible in the
      // resulting mode is skipped instead of being forced.
      const mode = node.flexMode;
      for (const key of LAYOUT_KEYS) {
        if (own(patch.layout, key) || !own(layoutBefore, key)) continue;
        const applicable = key === 'flexWrap' || LAYOUT_WRAP_ONLY.includes(key) ? mode === 'HORIZONTAL' : true;
        if (!applicable || (LAYOUT_WRAP_ONLY.includes(key) && node.flexWrap !== 'WRAP')) continue;
        const current = node[key];
        if (typeof layoutBefore[key] === 'number' ? sameNumber(current, layoutBefore[key]) : current === layoutBefore[key]) continue;
        setLayoutField(node, key, layoutBefore[key]);
      }
    }
  }

  async function createDesign(args, guard) {
    const page = currentPage(args.pageId);
    const parent = args.parentId ? mg.getNodeById(args.parentId) : localScope.kind === 'page' ? page : mg.getNodeById(localScope.rootId);
    structuralParent(parent, page, 'appendChild');
    validateTrees(args.nodes, parent.flexMode);
    const created = [];
    const entries = [];
    const parentBefore = containerFingerprint(parent);
    function build(spec, parent) {
      guard(); structuralParent(parent, page, 'appendChild');
      const creator = { frame: 'createFrame', rect: 'createRectangle', ellipse: 'createEllipse', text: 'createText' }[spec.type];
      if (typeof mg[creator] !== 'function') fail(`Host does not expose mg.${creator}`, 'UNSUPPORTED_CAPABILITY');
      const node = mg[creator]();
      if (!node || node.type !== TYPES[spec.type]) fail(`Host did not create native ${TYPES[spec.type]}`, 'UNSUPPORTED_CAPABILITY');
      created.push(node);
      parent.appendChild(node);
      if (node.type === 'FRAME' && node.flexMode !== undefined) setLayoutField(node, 'flexMode', 'NONE');
      entries.push({ node, spec });
      for (const child of spec.children || []) build(child, node);
      return node;
    }
    mg.commitUndo();
    try {
      const roots = args.nodes.map((spec) => build(spec, parent));
      const builtState = () => hashState([containerFingerprint(parent), ...created.map(node => nodeFingerprint(node))]);
      const builtSnapshot = builtState();
      for (const { node, spec } of entries) if (node.type === 'TEXT') { await loadFonts(node); await loadPatchFont(node, spec); guard(); }
      guard(); structuralParent(parent, page, 'appendChild');
      if (builtState() !== builtSnapshot) fail('Parent changed while loading fonts; read it again', 'CONFLICT');
      for (const { node, spec } of entries) prepareLayout(node, spec);
      for (const { node, spec } of entries) {
        guard(); assertScopedNode(node, page);
        if (!spec.layout) apply(node, spec);
      }
      // Children acquire their final sizes before a parent starts native layout.
      for (const { node, spec } of entries.slice().reverse()) {
        guard(); assertScopedNode(node, page);
        if (spec.layout) apply(node, spec);
      }
      const value = { pageId: page.id, rootIds: roots.map((node) => node.id), nodes: created.map(summary) };
      mg.commitUndo();
      return value;
    } catch (error) {
      const cleanupErrors = [];
      for (const node of created.slice().reverse()) {
        try {
          if (!node.removed) node.remove();
          if (!node.removed) cleanupErrors.push('native removal was not confirmed');
        } catch (cleanupError) { cleanupErrors.push(errorText(cleanupError)); }
      }
      try {
        if (containerFingerprint(parent) !== parentBefore) cleanupErrors.push('parent/layout state changed; inspect the tree before retrying');
      } catch (cleanupError) { cleanupErrors.push(errorText(cleanupError)); }
      if (cleanupErrors.length) rollbackUnconfirmed(error, `cleanup failed: ${cleanupErrors.join('; ')}`, 'Design creation');
      throw error;
    }
  }

  const INSTANCE_PROPERTY_LIMIT = 100;

  function instancePropertyState(node) {
    if (node.type !== 'INSTANCE') return undefined;
    const copy = (items, label, fields) => {
      if (items === undefined) return null;
      if (!Array.isArray(items)) fail(`Host does not expose ${label} as an array`, 'UNSUPPORTED_CAPABILITY');
      if (items.length > INSTANCE_PROPERTY_LIMIT) fail(`${label} exceeds ${INSTANCE_PROPERTY_LIMIT} properties`, 'LIMIT_EXCEEDED');
      return items.map(item => {
        object(item, label);
        const result = {};
        for (const key of fields) if (item[key] !== undefined) {
          const value = item[key];
          if (typeof value !== 'string' && typeof value !== 'boolean') fail(`Invalid native ${label}.${key}`, 'UNSUPPORTED_CAPABILITY');
          if (typeof value === 'string' && value.length > (key === 'value' ? 10000 : 200)) fail(`${label}.${key} exceeds the read limit`, 'LIMIT_EXCEEDED');
          result[key] = value;
        }
        return result;
      });
    };
    return {
      componentProperties: copy(node.componentProperties, 'componentProperties', ['id', 'name', 'type', 'value', 'alias', 'valueAlias', 'isDefaultValue']),
      variantProperties: copy(node.variantProperties, 'variantProperties', ['property', 'value', 'componentSetProperAlias', 'alias']),
    };
  }

  function validateInstancePatch(patch) {
    keys(patch, ['instanceProperties'], 'patch');
    keys(patch.instanceProperties, ['text', 'variants'], 'instanceProperties');
    const changes = patch.instanceProperties;
    let count = 0;
    for (const kind of ['text', 'variants']) if (own(changes, kind)) {
      const items = changes[kind], key = kind === 'text' ? 'id' : 'property';
      const limit = kind === 'text' ? INSTANCE_PROPERTY_LIMIT : 1;
      if (!Array.isArray(items) || !items.length || items.length > limit) fail(`${kind} must contain 1..${limit} entries`);
      const seen = new Set();
      for (const item of items) {
        keys(item, [key, 'value'], kind);
        string(item[key], `${kind}.${key}`, 200);
        string(item.value, `${kind}.value`, kind === 'text' ? 10000 : 200, true);
        if (seen.has(item[key])) fail(`Duplicate ${kind}.${key}`);
        seen.add(item[key]); count++;
      }
    }
    if (!count || count > INSTANCE_PROPERTY_LIMIT) fail(`instanceProperties must contain 1..${INSTANCE_PROPERTY_LIMIT} changes`);
    return changes;
  }

  function resolveInstanceChanges(node, changes, state) {
    if ((changes.text && state.componentProperties === null) || (changes.variants && state.variantProperties === null)) fail('Host does not expose the requested instance properties', 'UNSUPPORTED_CAPABILITY');
    for (const { id } of changes.text || []) {
      const matches = state.componentProperties?.filter(item => item.id === id) || [];
      if (matches.length !== 1 || matches[0].type !== 'TEXT' || typeof matches[0].value !== 'string') {
        fail('text.id must exactly identify one public TEXT property on this instance; names, aliases and unsupported types are refused');
      }
    }
    for (const { property } of changes.variants || []) {
      const matches = state.variantProperties?.filter(item => item.property === property) || [];
      if (matches.length !== 1 || typeof matches[0].value !== 'string') fail('variants.property must exactly identify one native variantProperties property; aliases are refused');
    }
    if (changes.text && typeof node.setProperties !== 'function') fail('Host does not expose instance.setProperties', 'UNSUPPORTED_CAPABILITY');
    if (changes.variants && typeof node.setVariantPropertyValues !== 'function') fail('Host does not expose instance.setVariantPropertyValues', 'UNSUPPORTED_CAPABILITY');
  }

  function updateInstance(node, args, page, guard, before) {
    const changes = validateInstancePatch(args.patch);
    ordinaryAncestors(node.parent, page);
    const beforeState = instancePropertyState(node);
    resolveInstanceChanges(node, changes, beforeState);
    if (typeof mg.commitUndo !== 'function' || typeof mg.triggerUndo !== 'function') fail('Host does not expose synchronous undo boundaries', 'UNSUPPORTED_CAPABILITY');
    const check = () => {
      guard(); assertScopedNode(node, page); ordinaryAncestors(node.parent, page);
      if (node.type !== 'INSTANCE' || mg.getNodeById(args.id) !== node) fail('Instance identity changed', 'CONFLICT');
    };
    check();
    if (nodeFingerprint(node) !== before) fail('Instance changed before editing', 'CONFLICT');
    const parent = node.parent, parentBefore = containerFingerprint(parent);
    let asynchronous = false;
    const set = (method, items, key) => {
      const result = node[method](Object.fromEntries(items.map(item => [item[key], item.value])));
      if (result && typeof result.then === 'function') {
        asynchronous = true;
        // The public contract is void. Observe a rejection after already reporting uncertainty.
        Promise.resolve(result).catch(() => {});
        fail(`Host ${method} returned an asynchronous result`, 'UNSUPPORTED_CAPABILITY');
      }
      check();
    };
    mg.commitUndo();
    try {
      if (changes.variants) set('setVariantPropertyValues', changes.variants, 'property');
      // Variant switching can change the public property schema; resolve the exact IDs again.
      resolveInstanceChanges(node, changes, instancePropertyState(node));
      if (changes.text) set('setProperties', changes.text, 'id');
      const after = instancePropertyState(node);
      resolveInstanceChanges(node, changes, after);
      for (const [kind, key, list] of [['text', 'id', after.componentProperties], ['variants', 'property', after.variantProperties]]) {
        for (const item of changes[kind] || []) {
          if (list.find(value => value[key] === item[key])?.value !== item.value) fail(`Host did not apply ${kind}.${item[key]}; variant values must exist in the native component set`, 'UNSUPPORTED_CAPABILITY');
        }
      }
      const untouched = state => ({
        componentProperties: state.componentProperties?.filter(item => !changes.variants || item.type !== 'VARIANT').map(item => {
          const { value, ...identity } = item;
          return changes.text?.some(change => change.id === item.id) ? identity : item;
        }),
        variantProperties: state.variantProperties?.map(item => changes.variants?.some(change => change.property === item.property)
          ? { property: item.property } : item),
      });
      if (hashState(untouched(after)) !== hashState(untouched(beforeState))) fail('Host changed an unrequested public property or property identity', 'UNSUPPORTED_CAPABILITY');
      check();
      const value = { pageId: page.id, node: nodeDetails(node) };
      mg.commitUndo();
      return value;
    } catch (error) {
      if (asynchronous) unconfirmed(error, 'Instance property update', node.id);
      let changed;
      try {
        changed = mg.getNodeById(args.id) !== node || nodeFingerprint(node) !== before || containerFingerprint(parent) !== parentBefore;
      } catch (readError) {
        unconfirmed(new Error(`${errorText(error)}; cannot inspect failed mutation: ${errorText(readError)}`), 'Instance property update', node.id);
      }
      // An ignored/rejected setter may create no undo entry; undoing then could affect earlier work.
      if (!changed) throw error;
      try {
        // Both setters are public synchronous void APIs; only this operation is inside the boundary.
        mg.triggerUndo();
        if (mg.getNodeById(args.id) !== node || node.type !== 'INSTANCE' || nodeFingerprint(node) !== before || containerFingerprint(parent) !== parentBefore) fail('undo did not restore the instance properties/subtree or parent context');
      } catch (undoError) {
        unconfirmed(Object.assign(new Error(`${errorText(error)}; rollback failed: ${errorText(undoError)}`), { code: 'ROLLBACK_FAILED' }), 'Instance property update', node.id, true);
      }
      throw error;
    }
  }

  function rollbackUnconfirmed(error, reason, operation) {
    unconfirmed(Object.assign(new Error(`${errorText(error)}; ${reason}`), { code: 'ROLLBACK_FAILED' }), operation, undefined, true);
  }

  function rollbackChanged(error, operation, unchanged) {
    let clean;
    try { clean = unchanged(); }
    catch (readError) { unconfirmed(readError, operation); }
    // A rejected setter may not create an undo entry; an empty undo could consume the user's edit.
    if (!clean) {
      try {
        mg.triggerUndo();
        if (!unchanged()) fail('undo did not restore the affected nodes');
      } catch (undoError) { rollbackUnconfirmed(error, `undo failed: ${errorText(undoError)}`, operation); }
    }
    throw error;
  }

  // Whole-tree replacement: one declaration instead of N patches. The caller passes the child IDs it read, so a stale
  // snapshot is refused instead of silently overwriting work that arrived in between. A declared {type:"existing"} child
  // is kept as it is and only takes its declared position, so a container holding an instance can still be reworked.
  async function syncTree(args, guard) {
    const page = currentPage(args.pageId);
    const parent = mg.getNodeById(args.parentId);
    structuralParent(parent, page, 'appendChild');
    validateTrees(args.nodes, parent.flexMode, { allowExisting: true });
    if (!Array.isArray(args.expectedChildIds) || args.expectedChildIds.some(id => typeof id !== 'string' || !id || id.length > 200))
      fail('expectedChildIds must list the exact native child IDs of the container');
    const before = (parent.children || []).map(node => node.id);
    if (before.length !== args.expectedChildIds.length || before.some((id, index) => id !== args.expectedChildIds[index]))
      fail('Container children changed since expectedChildIds was read; read the container again', 'CONFLICT');
    const kept = new Map();
    for (const spec of args.nodes) {
      if (spec?.type !== 'existing') continue;
      if (!before.includes(spec.id)) fail(`existing node ${spec.id} is not a current child of the container`, 'NODE_NOT_FOUND');
      if (kept.has(spec.id)) fail(`existing node ${spec.id} is declared twice`);
      const node = mg.getNodeById(spec.id);
      if (!node || node.removed) fail(`existing node ${spec.id} is gone; read the container again`, 'NODE_NOT_FOUND');
      kept.set(spec.id, node);
    }
    const doomed = (parent.children || []).filter(node => !kept.has(node.id));
    let visits = 0;
    const hasComponent = node => {
      if (++visits > 2000) fail('Container subtree exceeds the replacement budget; replace a smaller container', 'LIMIT_EXCEEDED');
      if (['COMPONENT', 'INSTANCE', 'COMPONENT_SET'].includes(node.type)) return true;
      return (node.children || []).some(hasComponent);
    };
    for (const node of doomed) {
      if (node.type === 'GROUP' || hasComponent(node))
        fail(`child ${node.id} (${node.type}) carries component or group structure a declaration cannot rebuild; declare it as {type:"existing"} to keep it, or remove it explicitly with edit_structure`, 'UNSUPPORTED_CAPABILITY');
    }
    // createDesign rolls its own children back on failure, so a rejected tree leaves the container untouched.
    const fresh = args.nodes.filter(spec => spec?.type !== 'existing');
    const created = fresh.length ? await createDesign({ pageId: page.id, parentId: parent.id, nodes: fresh }, guard) : { rootIds: [] };
    const removed = [], rootIds = created.rootIds.slice();
    try {
      for (const node of doomed) {
        guard();
        if (!node.removed) node.remove();
        if (!node.removed) fail('Host did not confirm removal of a replaced child', 'UNSUPPORTED_CAPABILITY');
        removed.push(node.id);
      }
      // Creation only appends, so the declared sequence is restored explicitly, kept children included.
      structuralParent(parent, page, 'insertChild');
      let next = 0;
      const ordered = args.nodes.map(spec => spec?.type === 'existing' ? kept.get(spec.id) : mg.getNodeById(rootIds[next++]));
      if (ordered.some(node => !node || node.removed || node.parent?.id !== parent.id))
        fail('A declared child is missing from the container after replacement', 'UNSUPPORTED_CAPABILITY');
      ordered.forEach((node, index) => {
        guard();
        if (parent.children.map(child => child.id)[index] !== node.id) parent.insertChild(index, node);
        if (parent.children.map(child => child.id)[index] !== node.id) fail('Host did not confirm the declared child order', 'UNSUPPORTED_CAPABILITY');
      });
      mg.commitUndo();
    } catch (error) {
      unconfirmed(error, 'Whole-tree replacement', parent.id);
    }
    guard();
    return { pageId: page.id, parentId: parent.id, rootIds, keptChildIds: [...kept.keys()].slice(0, 100), removedChildIds: removed.slice(0, 100) };
  }
  async function updateNode(args, guard) {
    const page = currentPage(args.pageId);
    const sourceFile = localScope.documentId;
    const node = mg.getNodeById(args.id);
    assertScopedNode(node, page);
    const before = nodeFingerprint(node);
    if (node.type === 'INSTANCE') return updateInstance(node, args, page, guard, before);
    ordinaryAncestors(node.parent, page);
    if (!Object.values(TYPES).includes(node.type)) fail('unsupported node type');
    validatePatch(args.patch, node.type);
    if (own(args.patch, 'fill') && Array.isArray(node.fills) && node.fills.some(fill =>
      fill.colorStyleId || fill.gradientStops?.some(stop => stop.colorStyleId))) {
      fail('fill patch would remove a bound color reference; use bind_color_variable to change the binding', 'BOUND_COLOR');
    }
    if (own(args.patch, 'stroke') && Array.isArray(node.strokes) && node.strokes.some(stroke =>
      stroke.colorStyleId || stroke.gradientStops?.some(stop => stop.colorStyleId))) {
      fail('stroke patch would remove a bound color reference; use bind_color_variable to change the binding', 'BOUND_COLOR');
    }
    if (own(args.patch, 'opacity') && typeof node.opacity !== 'number') fail('Host does not expose native opacity', 'UNSUPPORTED_CAPABILITY');
    if (own(args.patch, 'strokeWeight') && typeof node.strokeWeight !== 'number') fail('Host does not expose native strokeWeight', 'UNSUPPORTED_CAPABILITY');
    if (!Object.keys(args.patch).length) fail('patch must contain at least one property');
    prepareLayout(node, args.patch);
    if (node.type === 'TEXT') await loadFonts(node);
    if (node.type === 'TEXT') await loadPatchFont(node, args.patch);
    guard(); assertScopedNode(node, page);
    ordinaryAncestors(node.parent, page);
    if (nodeFingerprint(node) !== before) fail('Node changed while loading fonts', 'CONFLICT');
    if (node.parent.type === 'FRAME' && ['HORIZONTAL', 'VERTICAL'].includes(node.parent.flexMode) &&
        ['x', 'y'].some((key) => own(args.patch, key))) {
      fail('x/y are controlled by the auto-layout parent');
    }
    const affectedParent = node.id === localScope.rootId ? node : node.parent;
    const parentBefore = containerFingerprint(affectedParent);
    mg.commitUndo();
    try {
      apply(node, args.patch);
      guard(); assertScopedNode(node, page);
      const value = { pageId: page.id, node: summary(node) };
      mg.commitUndo();
      return value;
    } catch (error) {
      rollbackChanged(error, 'Node update', () => {
        if (documentId() !== sourceFile || mg.document.currentPage?.id !== page.id) fail('Page changed before rollback', 'SCOPE_CHANGED');
        const current = mg.getNodeById(args.id);
        return current && !current.removed && nodeFingerprint(current) === before && containerFingerprint(affectedParent) === parentBefore;
      });
    }
  }

  async function updateNodes(args, guard) {
    const page = currentPage(args.pageId);
    if (!Array.isArray(args.nodes) || args.nodes.length < 1 || args.nodes.length > 20) fail('nodes must contain 1..20 entries');
    if (!Object.keys(args.patch || {}).length) fail('patch must contain at least one property');
    const seen = new Set(), prepared = [];
    // Position inside an auto-layout parent is derived: a size change on one child moves its siblings, which must not
    // read as "the node changed underneath us" and abort the rest of the batch.
    const batchFingerprint = node => nodeFingerprint(node, node.parent ? { id: node.parent.id, reflow: true } : undefined);
    for (let index = 0; index < args.nodes.length; index++) {
      const item = args.nodes[index];
      keys(item, ['id'], `nodes[${index}]`);
      string(item.id, `nodes[${index}].id`, 200);
      if (seen.has(item.id)) fail(`nodes[${index}].id duplicates an earlier ID`);
      seen.add(item.id);
      const node = mg.getNodeById(item.id);
      assertScopedNode(node, page);
      if (!Object.values(TYPES).includes(node.type)) fail(`nodes[${index}] must be an ordinary frame, rectangle, ellipse or text node`);
      ordinaryAncestors(node.parent, page);
      const before = batchFingerprint(node);
      validatePatch(args.patch, node.type, `patch`);
      if (own(args.patch, 'fill') && Array.isArray(node.fills) && node.fills.some(fill => fill.colorStyleId || fill.gradientStops?.some(stop => stop.colorStyleId))) {
        fail(`nodes[${index}] fill patch would remove a bound color reference`, 'BOUND_COLOR');
      }
      if (own(args.patch, 'stroke') && Array.isArray(node.strokes) && node.strokes.some(stroke => stroke.colorStyleId || stroke.gradientStops?.some(stop => stop.colorStyleId))) {
        fail(`nodes[${index}] stroke patch would remove a bound color reference`, 'BOUND_COLOR');
      }
      if (own(args.patch, 'opacity') && typeof node.opacity !== 'number') fail(`nodes[${index}] does not expose native opacity`, 'UNSUPPORTED_CAPABILITY');
      if (own(args.patch, 'strokeWeight') && typeof node.strokeWeight !== 'number') fail(`nodes[${index}] does not expose native strokeWeight`, 'UNSUPPORTED_CAPABILITY');
      prepareLayout(node, args.patch);
      if (node.type === 'TEXT') await loadFonts(node);
      if (node.type === 'TEXT') await loadPatchFont(node, args.patch);
      guard(); assertScopedNode(node, page); ordinaryAncestors(node.parent, page);
      if (batchFingerprint(node) !== before) fail(`nodes[${index}] changed during preflight`, 'CONFLICT');
      if (node.parent.type === 'FRAME' && ['HORIZONTAL', 'VERTICAL'].includes(node.parent.flexMode) && ['x', 'y'].some(key => own(args.patch, key))) {
        fail(`nodes[${index}] x/y are controlled by the auto-layout parent`);
      }
      prepared.push({ node, before });
    }

    const results = [];
    for (let index = 0; index < prepared.length; index++) {
      const { node, before } = prepared[index];
      try {
        guard(); assertScopedNode(node, page); ordinaryAncestors(node.parent, page);
        if (batchFingerprint(node) !== before) {
          results.push({ id: node.id, status: 'not_executed', error: 'Node changed after batch preflight' });
          for (const pending of prepared.slice(index + 1)) results.push({ id: pending.node.id, status: 'not_executed' });
          return { pageId: page.id, status: 'stopped', code: 'CONFLICT', resultConfirmed: true, safeToRetry: index === 0, results };
        }
        apply(node, args.patch);
        const readback = nodeDetails(node);
        results.push({ id: node.id, status: 'applied', node: readback });
      } catch (error) {
        // No undo boundary here: compare the live snapshot to separate "nothing applied" from "unknown".
        let restored = false;
        try { restored = batchFingerprint(node) === before; } catch { restored = false; }
        results.push({ id: node.id, status: restored ? 'not_executed' : 'result_unconfirmed', error: errorText(error).slice(0, 300) });
        for (const pending of prepared.slice(index + 1)) results.push({ id: pending.node.id, status: 'not_executed' });
        return restored
          ? { pageId: page.id, status: 'stopped', code: error.code || 'WRITE_FAILED', resultConfirmed: true, safeToRetry: index === 0, results }
          : { pageId: page.id, status: 'stopped', code: 'RESULT_UNCONFIRMED', resultConfirmed: false, safeToRetry: false, results };
      }
    }
    return { pageId: page.id, status: 'completed', results };
  }
  function ordinaryAncestors(node, page) {
    for (let current = node; current && current !== page; current = current.parent) {
      if (current.type !== 'FRAME') fail('Edits cannot cross components, instances or nonordinary containers');
    }
  }

  function structuralParent(node, page, method = 'insertChild') {
    assertScopedNode(node, page);
    if (!['PAGE', 'FRAME'].includes(node.type) || typeof node[method] !== 'function') {
      fail(`Structural parents must be ordinary pages or frames with ${method}`, 'UNSUPPORTED_CAPABILITY');
    }
    // Component definitions and instance descendants can propagate edits outside this scope.
    ordinaryAncestors(node, page);
  }

  // Structural edits stay inside ordinary subtrees. The walk decides type safety and the size bound without hashing.
  function ordinarySubtree(node, page) {
    assertScopedNode(node, page);
    const stack = [node];
    let count = 0;
    while (stack.length) {
      const item = stack.pop();
      if (++count > SUBTREE_NODE_LIMIT) fail(`Subtree exceeds the ${SUBTREE_NODE_LIMIT}-node structural limit; edit a smaller subtree`, 'LIMIT_EXCEEDED');
      if (!Object.values(TYPES).includes(item.type)) fail('Structural edits only support ordinary frame, rectangle and text subtrees');
      for (const child of item.children || []) stack.push(child);
    }
  }

  // Deletion may also remove component instances and subtrees containing them; definitions stay refused.
  function deletableSubtree(node, page) {
    assertScopedNode(node, page);
    // Deleting must not rewrite instance internals: the source parent chain stays ordinary.
    ordinaryAncestors(node.parent, page);
    const stack = [node];
    let count = 0;
    while (stack.length) {
      const item = stack.pop();
      if (++count > SUBTREE_NODE_LIMIT) fail('Subtree is too large to delete through this tool', 'UNSUPPORTED_CAPABILITY');
      if (item.type !== 'INSTANCE' && !Object.values(TYPES).includes(item.type)) {
        fail('Deletion supports ordinary nodes and component instances only; component definitions must be edited in the canvas');
      }
      // Instance internals mirror the component definition; only the instance itself is judged here.
      if (item.type !== 'INSTANCE') for (const child of item.children || []) stack.push(child);
    }
  }

  async function editStructure(args, guard) {
    const page = currentPage(args.pageId);
    if (!['move', 'duplicate', 'delete'].includes(args.operation)) fail('operation must be move, duplicate or delete');
    const node = mg.getNodeById(args.id);
    assertScopedNode(node, page);
    if (node.id === localScope.rootId) fail('Cannot structurally edit the authorized root', 'OUTSIDE_SCOPE');
    if (args.operation === 'delete') deletableSubtree(node, page); else ordinarySubtree(node, page);
    const sourceParent = node.parent;
    structuralParent(sourceParent, page);
    const sourceBefore = containerFingerprint(sourceParent, true);
    const sourceIndex = sourceParent.children.findIndex(child => child.id === node.id);
    if (sourceIndex < 0) fail('Source parent no longer contains the node', 'CONFLICT');
    let parent, index;
    if (args.operation === 'delete') {
      if (['parentId', 'index'].some(key => own(args, key))) fail('delete does not accept destination parameters');
      if (typeof node.remove !== 'function') fail('Host does not expose remove', 'UNSUPPORTED_CAPABILITY');
    } else {
      parent = mg.getNodeById(args.parentId);
      assertScopedNode(parent, page);
      structuralParent(parent, page);
      for (let current = parent; current; current = current.parent) {
        if (current.id === node.id) fail('Destination cannot be the source or its descendant');
        if (current === page) break;
      }
      if (args.operation === 'duplicate' && typeof node.clone !== 'function') fail('Host does not expose clone', 'UNSUPPORTED_CAPABILITY');
      const last = parent.children.length - (args.operation === 'move' && parent === sourceParent ? 1 : 0);
      index = own(args, 'index') ? args.index : last;
      if (!Number.isInteger(index) || index < 0 || index > last) fail(`index must be a final integer position in [0, ${last}]`);
    }
    guard();
    const sourceFile = localScope.documentId;
    const destinationBefore = parent && parent !== sourceParent ? containerFingerprint(parent, true) : undefined;
    const before = nodeFingerprint(node);
    let copy;
    mg.commitUndo();
    try {
      if (args.operation === 'delete') {
        node.remove();
        if (!node.removed || sourceParent.children.some(child => child.id === node.id)) fail('Host did not remove the subtree', 'UNSUPPORTED_CAPABILITY');
      } else {
        const target = args.operation === 'duplicate' ? (copy = node.clone()) : node;
        if (!target || target.removed || (args.operation === 'duplicate' && target.id === node.id)) fail('Host did not create a distinct clone', 'UNSUPPORTED_CAPABILITY');
        guard(); assertScopedNode(target, page);
        parent.insertChild(index, target);
        guard(); assertScopedNode(target, page);
        if (target.parent !== parent || parent.children[index]?.id !== target.id) fail('Host did not apply the final child index', 'UNSUPPORTED_CAPABILITY');
      }
      guard();
      mg.commitUndo();
      return { pageId: page.id, id: copy ? copy.id : node.id, operation: args.operation,
        ...(copy ? { sourceId: node.id } : {}), sourceParentId: sourceParent.id, sourceIndex,
        ...(parent ? { parentId: parent.id, index, node: nodeDetails(copy || node) } : {}) };
    } catch (error) {
      rollbackChanged(error, 'Structural edit', () => {
        if (documentId() !== sourceFile || mg.document.currentPage?.id !== page.id) fail('Page changed before rollback', 'SCOPE_CHANGED');
        const current = mg.getNodeById(args.id);
        return current && !current.removed && nodeFingerprint(current) === before &&
          containerFingerprint(sourceParent, true) === sourceBefore &&
          (destinationBefore === undefined || containerFingerprint(parent, true) === destinationBefore) && (!copy || copy === node || copy.removed);
      });
    }
  }

  function resourceArray(value, label) {
    if (!Array.isArray(value)) fail(`Host does not expose ${label} as an array`, 'UNSUPPORTED_CAPABILITY');
    if (value.length > RESOURCE_SCAN_LIMIT) fail(`${label} exceeds the ${RESOURCE_SCAN_LIMIT} resource scan limit`, 'LIMIT_EXCEEDED');
    return value;
  }

  async function subscribedEntries(guard) {
    if (typeof mg.getTeamLibraryAsync !== 'function') fail('Host does not expose getTeamLibraryAsync', 'UNSUPPORTED_CAPABILITY');
    const libraries = await mg.getTeamLibraryAsync();
    guard();
    const entries = [];
    for (const library of resourceArray(libraries, 'subscribed libraries')) {
      for (const component of resourceArray(library?.componentList, 'componentList')) {
        if (entries.length >= RESOURCE_SCAN_LIMIT) fail('Subscribed components exceed the resource scan limit', 'LIMIT_EXCEEDED');
        entries.push({ library, component });
      }
    }
    return entries;
  }

  const catalogKey = value => typeof value === 'string' && value.length <= 200 && !!value.trim();
  // A concrete entry's readable component name is its component set: the stored name is only the variant string, which
  // is useless for choosing a control. Both are returned so a caller can group by set without another round trip.
  function componentSetEntry(entries, { library, component }) {
    const setKey = component.componentSetUkey;
    if (!catalogKey(setKey)) return undefined;
    return entries.find(entry => entry.library === library && entry.component?.type === 'COMPONENT_SET' && entry.component.ukey === setKey);
  }
  // The set carries the readable name; the concrete entry only names its variant string, which is useless for choosing a
  // control. Variant axes are not available here: this host ships no property definition on either entry.
  function componentSetName(set) {
    const name = set?.component?.name;
    return catalogKey(name) ? String(name).slice(0, 200) : null;
  }
  function compactComponent({ library, component }, entries) {
    const base = { componentUkey: component.ukey, name: String(component.name ?? '').slice(0, 200),
      libraryId: String(library.id ?? '').slice(0, 200), libraryName: String(library.name ?? '').slice(0, 200) };
    if (!entries) return base;
    const set = componentSetEntry(entries, { library, component });
    return { ...base, componentSetName: componentSetName(set) };
  }

  async function subscribedComponents(guard) {
    const entries = await subscribedEntries(guard);
    const result = [], seen = new Set();
    for (const entry of entries) {
      const c = entry.component;
      if (c?.type !== 'COMPONENT' || !catalogKey(c.ukey) || seen.has(c.ukey)) continue;
      seen.add(c.ukey); result.push(compactComponent(entry, entries));
    }
    return result;
  }

  function catalogVariants(entry) {
    const variants = new Map(), props = entry?.properties;
    if (!Array.isArray(props)) return variants;
    if (props.length > 100) fail('Too many catalog properties', 'LIMIT_EXCEEDED');
    let total = 0;
    for (const prop of props) {
      if (prop?.type !== 'VARIANT' || !catalogKey(prop.name)) continue;
      const opts = prop.variantOptions;
      if (Array.isArray(opts) && (total += opts.length) > 256) fail('Too many catalog variant options', 'LIMIT_EXCEEDED');
      const valid = Array.isArray(opts) && opts.length && Array.from(opts).every(catalogKey);
      if (variants.has(prop.name)) variants.set(prop.name, null);
      else variants.set(prop.name, opts === undefined ? undefined : valid ? [...new Set(opts)] : null);
    }
    return variants;
  }

  async function componentDetails(key, guard) {
    const entries = await subscribedEntries(guard);
    const matches = entries.filter(({ component: c }) => c?.type === 'COMPONENT' && c.ukey === key);
    if (!matches.length) fail('No exact subscribed concrete component', 'RESOURCE_NOT_FOUND');
    if (matches.length !== 1) fail('Ambiguous subscribed component key', 'UNSUPPORTED_CAPABILITY');
    const [match] = matches, setKey = match.component.componentSetUkey;
    const componentSetUkey = catalogKey(setKey) ? setKey : null;
    const details = { kind: 'component', ...compactComponent(match, entries), componentSetUkey, variants: null };
    if (!componentSetUkey || !catalogKey(match.library.id)) return details;
    const sets = entries.filter(({ library, component: c }) => library === match.library && c?.type === 'COMPONENT_SET' && c.ukey === setKey);
    if (sets.length > 1) return details;
    const set = catalogVariants(sets[0]?.component), ownProps = catalogVariants(match.component);
    const variants = [];
    for (const property of new Set([...set.keys(), ...ownProps.keys()])) {
      const a = set.get(property), b = ownProps.get(property);
      // Two declarations of the same key must agree before either is evidence.
      const conflict = a === null || b === null || (a && b && (a.length !== b.length || !a.every(v => b.includes(v))));
      const options = conflict ? null : a ?? b ?? null;
      variants.push({ property, options, sourceUkey: options ? (a ? setKey : key) : null });
    }
    details.variants = variants.length ? variants : null;
    return details;
  }

  function localColor(variable) {
    return variable?.type === 'COLOR' && variable.isExternal === false &&
      typeof variable.id === 'string' && variable.id.trim() && variable.id.length <= 200;
  }

  function localNumber(variable) {
    return variable?.type === 'NUMBER' && variable.isExternal === false &&
      typeof variable.id === 'string' && variable.id.trim() && variable.id.length <= 200;
  }

  function localBoolean(variable) {
    return variable?.type === 'BOOLEAN' && variable.isExternal === false &&
      typeof variable.id === 'string' && variable.id.trim() && variable.id.length <= 200;
  }

  function localString(variable) {
    return variable?.type === 'STRING' && variable.isExternal === false &&
      typeof variable.id === 'string' && variable.id.trim() && variable.id.length <= 200;
  }


  // A local color token is typed COLOR with raw floatData; the official MCP and hosts also expose PAINT tokens that
  // carry a native Paint[] per mode. Both are bindable colors and both must be listed.
  function localPaint(variable) {
    return variable?.type === 'PAINT' && variable.isExternal === false &&
      typeof variable.id === 'string' && variable.id.trim() && variable.id.length <= 200;
  }

  // A PAINT token's per-mode value is a native Paint[]; only one opaque SOLID paint is a readable hex.
  function paintInMode(variable, modeId) {
    const modes = variable?.modes;
    if (!modes || !own(modes, modeId)) return null;
    const values = modes[modeId];
    if (!Array.isArray(values) || values.length !== 1) return null;
    const paint = values[0], color = paint?.color;
    if (!paint || paint.type !== 'SOLID' || paint.colorStyleId || !color || typeof color !== 'object' || Array.isArray(color)) return null;
    const rgb = ['r', 'g', 'b'].map(key => color[key]), alpha = color.a === undefined ? 1 : color.a;
    if (!rgb.every(channel => typeof channel === 'number' && Number.isFinite(channel) && channel >= 0 && channel <= 1)) return null;
    if (typeof alpha !== 'number' || Math.abs(alpha - 1) > 1e-6) return null;
    return '#' + rgb.map(channel => Math.round(channel * 255).toString(16).padStart(2, '0')).join('').toUpperCase();
  }

  function colorValueInMode(variable, modeId) {
    return variable?.type === 'PAINT' ? paintInMode(variable, modeId) : colorInMode(variable, modeId);
  }

  function localColorToken(variable) { return localColor(variable) || localPaint(variable); }

  function exactName(value, label) {
    string(value, label, 200);
    if (value.trim() !== value || /[\x00-\x1f\x7f]/.test(value)) fail(`${label} must be exact without control characters or padded segments`);
    return value;
  }

  // Public variables docs: modes are [{ id, name, collectionId }]; a host may omit collectionId on the embedded copy.
  function collectionModes(collection) {
    if (!collection || collection.isExternal !== false) fail('A verified local collection is required', 'CONFLICT');
    string(collection.id, 'native collection id', 200);
    let modes = resourceArray(collection.modes, 'collection modes');
    if (!modes.length || modes[0]?.collectionId === undefined) {
      if (typeof mg.variables.getModes !== 'function') fail(`Cannot confirm mode ownership for collection ${collection.id}`, 'UNSUPPORTED_CAPABILITY');
      const scoped = resourceArray(mg.variables.getModes(collection.id), 'scoped collection modes');
      if (modes.length && (scoped.length !== modes.length || modes.some((mode, index) => mode?.id !== scoped[index]?.id))) {
        fail(`Collection ${collection.id}: embedded=${modes.length}, scoped=${scoped.length}; mode ownership not confirmed`, 'UNSUPPORTED_CAPABILITY');
      }
      modes = scoped;
    }
    const seen = new Set(), result = [];
    for (const mode of modes) {
      string(mode?.id, 'native mode id', 200);
      if (mode.collectionId !== undefined && mode.collectionId !== collection.id) fail(`Mode owner differs from collection ${collection.id}`, 'UNSUPPORTED_CAPABILITY');
      if (seen.has(mode.id)) fail('Duplicate native mode identity', 'CONFLICT');
      seen.add(mode.id);
      result.push({ id: mode.id, name: typeof mode.name === 'string' && mode.name.trim() ? mode.name : null });
    }
    if (!result.length) fail(`Collection ${collection.id} has no readable mode`, 'UNSUPPORTED_CAPABILITY');
    return result;
  }


  // Public variables docs: raw COLOR modes hold [{ floatData: [r,g,b,a] }] per mode.
  function colorInMode(variable, modeId) {
    const modes = variable?.modes;
    if (!modes || !own(modes, modeId)) return null;
    const values = modes[modeId], raw = Array.isArray(values) && values.length === 1 ? values[0] : null;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw) || 'reference' in raw || Object.keys(raw).some(key => !['floatData', 'modeId'].includes(key)) ||
        (own(raw, 'modeId') && raw.modeId !== modeId) || !Array.isArray(raw.floatData) || raw.floatData.length !== 4) return null;
    const rgba = Array.from(raw.floatData);
    if (!rgba.every(v => Number.isFinite(v) && v >= 0 && v <= 1 && Math.abs(v - Math.round(v * 255) / 255) <= 1e-6) || Math.abs(rgba[3] - 1) > 1e-6) return null;
    return '#' + rgba.slice(0, 3).map(v => Math.round(v * 255).toString(16).padStart(2, '0')).join('').toUpperCase();
  }

  // Public variables docs: getVariables({ resolve }) adds resolvedValues; numbers cover FLOAT, radius, padding and stroke width.
  function resolvedNumbers(variables) {
    const map = new Map();
    for (const variable of resourceArray(variables, 'resolved variables')) {
      const resolved = variable?.resolvedValues;
      if (!resolved || typeof resolved !== 'object' || Array.isArray(resolved)) continue;
      const values = new Map();
      for (const modeId of Object.keys(resolved)) {
        const entry = resolved[modeId];
        if (entry && typeof entry === 'object' && entry.status === 'resolved' && typeof entry.value === 'number' && Number.isFinite(entry.value)) values.set(modeId, entry.value);
      }
      map.set(variable.id, values);
    }
    return map;
  }

  function semanticVariableNames(variables, groups) {
    const byId = new Map(variables.map(variable => [variable.id, variable])), branches = new Set(), leaves = new Map();
    let count = 0;
    const visit = (entries, parent = '', depth = 0) => {
      if (depth > 32) fail('Variable group depth exceeds 32', 'LIMIT_EXCEEDED');
      for (const entry of resourceArray(entries, 'variable groups')) {
        if (++count > RESOURCE_SCAN_LIMIT) fail('Variable group scan limit exceeded', 'LIMIT_EXCEEDED');
        string(entry?.id, 'native group/variable id', 200); string(entry?.name, 'native group/variable name', 200);
        const path = parent ? `${parent}/${entry.name}` : entry.name;
        string(path, 'native semantic path', 200);
        if (entry.isLeaf === true) {
          if (entry.children && entry.children.length) fail('Ambiguous native variable group identity', 'CONFLICT');
          // Hosts may list leaves of other collections; only this collection's leaves carry path evidence.
          if (!byId.has(entry.id)) continue;
          const seen = leaves.get(entry.id) ?? { paths: new Set(), names: new Set() };
          seen.paths.add(path); seen.names.add(entry.name); leaves.set(entry.id, seen);
        } else if (entry.isLeaf === false) {
          if (entry.name.includes('/') || branches.has(path)) fail('Ambiguous native group path', 'CONFLICT');
          branches.add(path); visit(entry.children ?? [], path, depth + 1);
        } else fail('Host does not expose native group leaf identities', 'UNSUPPORTED_CAPABILITY');
      }
    };
    visit(groups);
    // Group membership is established by leaf ID, never by a suffix or an alias. A host that reports one leaf
    // under several paths is trusted only when the native variable name itself confirms one of those paths.
    return new Map(variables.map(variable => {
      const seen = leaves.get(variable.id), paths = [...(seen?.paths ?? [])];
      if (!paths.length) return [variable.id, variable.name];
      if (paths.includes(variable.name)) return [variable.id, variable.name];
      if (paths.length === 1 && seen.names.size === 1 && seen.names.has(variable.name)) return [variable.id, paths[0]];
      fail('Ambiguous native variable group identity', 'CONFLICT');
    }));
  }

  function hexValue(value) {
    if (typeof value !== 'string' || !/^#[0-9a-f]{6}$/i.test(value)) fail('color must be #RRGGBB');
    const color = value.toUpperCase(), channels = [1, 3, 5].map(index => parseInt(color.slice(index, index + 2), 16) / 255);
    return { color, value: { r: channels[0], g: channels[1], b: channels[2], a: 1 } };
  }

  function numberValue(value) {
    if (typeof value !== 'number' || !Number.isFinite(value)) fail('value must be a finite number');
    return { number: value, value };
  }

  function requestedVariableModes(args, kind) {
    const singleKey = kind === 'COLOR' ? 'color' : 'value', parse = kind === 'COLOR' ? hexValue : numberValue;
    if (own(args, singleKey) === own(args, 'modes')) fail(`Pass either ${singleKey} or modes, not both`);
    if (!own(args, 'modes')) return { explicit: false, entries: [{ name: null, ...parse(args[singleKey]) }] };
    const modes = args.modes;
    if (!Array.isArray(modes) || !modes.length || modes.length > 10) fail('modes must contain 1-10 explicit entries');
    const names = new Set();
    return { explicit: true, entries: modes.map(entry => {
      object(entry, 'mode entry');
      keys(entry, ['name', singleKey], 'mode entry');
      const name = exactName(entry.name, 'mode name');
      if (names.has(name)) fail('Mode names must be unique');
      names.add(name);
      return { name, ...parse(entry[singleKey]) };
    }) };
  }

  async function ensureVariable(args, guard, kind) {
    const singleKey = kind === 'COLOR' ? 'color' : 'value', label = kind === 'COLOR' ? 'Color' : 'Number';
    currentPage(args.pageId);
    const collectionName = exactName(args.collectionName, 'collectionName'), name = exactName(args.name, 'name');
    if (name.split('/').some(part => !part || part.trim() !== part)) fail('Names must be exact nonempty paths without control characters or padded segments');
    const request = requestedVariableModes(args, kind), required = request.entries;
    const api = mg.variables;
    const methods = ['getCollections', 'getCollectionById', 'getVariables', 'getVariableById', 'getGroupList', 'createCollection', 'createVariable'];
    if (request.explicit) methods.push('renameMode', 'setVariableValue');
    if (required.length > 1) methods.push('addMode');
    for (const method of methods) {
      if (typeof api?.[method] !== 'function') fail(`Host does not expose variables.${method}`, 'UNSUPPORTED_CAPABILITY');
    }
    const read = async (method, ...values) => { guard(); const result = await api[method](...values); guard(); return result; };
    // A collection whose modes are still being configured cannot be matched by name yet.
    const modeIdsFor = (collection, configuring = false) => {
      // While a collection is being configured the host may still report no mode; only that path tolerates it.
      let modes;
      try { modes = collectionModes(collection); }
      catch (error) { if (!configuring) throw error; modes = []; }
      if (configuring) return modes.map(mode => mode.id);
      if (!request.explicit) {
        // A multi-mode collection has no single obvious target; name the modes so the caller can pass them exactly.
        if (modes.length > 1) fail(`Collection ${collection.id} has ${modes.length} native modes (${modes.map(mode => mode.name ?? mode.id).join(', ')}); pass every mode explicitly instead of one ${singleKey}`, 'INVALID_ARGUMENT', { nativeModes: modes.map(mode => mode.name ?? mode.id) });
        return [modes[0].id];
      }
      const byName = new Map(modes.map(mode => [mode.name, mode]));
      if (byName.size !== modes.length || byName.has(null)) fail('Collection exposes duplicate or missing mode names', 'CONFLICT');
      if (byName.size !== required.length) fail('The declared modes must match all native collection modes', 'CONFLICT');
      const ids = required.map(entry => byName.get(entry.name)?.id);
      if (ids.some(id => !id)) fail(`Collection ${collection.id} does not expose the requested modes: ${required.map(entry => entry.name).join(', ')}`, 'CONFLICT');
      return ids;
    };
    const state = async (expectedCollectionId, configuring = false, tolerant = effects.length > 0) => {
      const collections = resourceArray(await read('getCollections', true), 'native collections');
      const collectionIds = new Set();
      for (const collection of collections) {
        string(collection?.id, 'native collection id', 200);
        if (collectionIds.has(collection.id)) fail('Duplicate native collection identity', 'CONFLICT');
        collectionIds.add(collection.id);
      }
      const matches = collections.filter(collection => collection.name === collectionName && collection.isExternal !== true);
      if (matches.length > 1) fail('Duplicate exact local collection names', 'CONFLICT');
      const collection = matches[0];
      if (expectedCollectionId !== undefined && collection?.id !== expectedCollectionId) fail('Exact native collection identity changed', 'CONFLICT');
      const all = resourceArray(await read('getVariables'), 'native variables'), ids = new Set();
      for (const variable of all) {
        string(variable?.id, 'native variable id', 200);
        if (ids.has(variable.id)) fail('Duplicate native variable identity', 'CONFLICT');
        ids.add(variable.id);
      }
      if (!collection) return { collectionIds, ids, matches: [] };
      const modeIds = modeIdsFor(collection, configuring);
      const native = await read('getCollectionById', collection.id);
      if (native?.id !== collection.id || native.name !== collectionName || modeIdsFor(native, configuring).join() !== modeIds.join()) fail('Host returned the wrong native collection', 'CONFLICT');
      const variables = all.filter(variable => variable.collectionId === collection.id);
      for (const variable of variables) string(variable.name, 'native variable name', 200);
      const groups = await read('getGroupList', collection.id);
      let names;
      try { names = semanticVariableNames(variables, groups); }
      catch (error) {
        // Group paths exist only to detect same-name duplicates. Once this command already created something, a host
        // that cannot describe its groups must not turn a confirmed creation into an unknown result: fall back to the
        // native names, which still identify an exact match.
        if (!tolerant || !groupIdentityError(error)) throw error;
        names = new Map(variables.map(variable => [variable.id, variable.name]));
      }
      const exact = variables.filter(variable => names.get(variable.id) === name);
      if (exact.length > 1) fail('Duplicate exact semantic variable names', 'CONFLICT');
      let resolved = null;
      if (kind === 'NUMBER') {
        // A just-created variable can still resolve as unresolved; re-read the documented values a few times so a
        // cache lag is never reported as a value mismatch. The last read stays authoritative.
        for (let attempt = 0; attempt < 3; attempt++) {
          resolved = resolvedNumbers(await read('getVariables', { collectionId: collection.id, resolve: {} }));
          const pending = exact.some(variable => modeIds.some(modeId => typeof resolved.get(variable.id)?.get(modeId) !== 'number'));
          if (!pending || attempt === 2) break;
          await new Promise(settle => setTimeout(settle, 150));
          guard();
        }
      }
      guard();
      return { collection: native, collectionIds, ids, matches: exact, modeIds, resolved };
    };
    const verifyValue = (current, variable) => {
      if (kind === 'COLOR' ? !localColor(variable) : !localNumber(variable)) fail('Same-name variable has a different type or origin', 'CONFLICT');
      if (variable.collectionId !== current.collection.id) fail('Same-name variable belongs to another collection', 'CONFLICT');
      if (kind === 'COLOR') {
        // A value for a mode the collection does not expose is an unresolved/foreign state, not a match.
        const modes = variable.modes && typeof variable.modes === 'object' && !Array.isArray(variable.modes) ? variable.modes : {};
        if (Object.keys(modes).length !== current.modeIds.length || current.modeIds.some(modeId => !own(modes, modeId))) {
          fail('Same-name variable does not expose exactly the confirmed collection modes', 'CONFLICT');
        }
        const actual = current.modeIds.map(modeId => colorInMode(variable, modeId));
        if (actual.some((color, index) => color !== required[index].color)) fail('Same-name variable has a different, referenced or unsupported raw COLOR value', 'CONFLICT');
        return;
      }
      const values = current.resolved?.get(variable.id);
      if (!values) fail('Host does not expose resolved numeric values; cannot confirm this NUMBER variable', 'UNSUPPORTED_CAPABILITY');
      const actual = current.modeIds.map(modeId => values.get(modeId));
      if (actual.some((value, index) => typeof value !== 'number' || Math.abs(value - required[index].number) > 1e-6))
        fail('Same-name variable has a different, referenced or unresolved numeric value', 'CONFLICT');
    };
    const verify = async (current, id, requireName = true) => {
      const variable = current.matches[0];
      if (!variable || variable.id !== id) fail('Host did not confirm the exact native semantic variable identity', 'CONFLICT');
      verifyValue(current, variable);
      const native = await read('getVariableById', id);
      if (native?.id !== id || (requireName && native.name !== variable.name)) fail('Host returned the wrong native variable identity/name', 'CONFLICT');
      verifyValue(current, native);
      guard();
    };
    const verifyById = async (id, collectionId) => {
      const variables = resourceArray(await read('getVariables'), 'native variables');
      const collection = await read('getCollectionById', collectionId);
      if (!collection || collection.id !== collectionId || collection.name !== collectionName) fail('Host returned the wrong native collection', 'CONFLICT');
      const modeIds = modeIdsFor(collection, true);
      const resolved = kind === 'NUMBER' ? resolvedNumbers(await read('getVariables', { collectionId, resolve: {} })) : null;
      const matches = variables.filter(variable => variable.id === id && variable.collectionId === collectionId);
      const current = { collection, collectionIds: new Set([collectionId]), ids: new Set(variables.map(variable => variable.id)), matches, modeIds, resolved };
      await verify(current, id, false);
      return current;
    };
    const summaryOf = (result, variableId, collectionId, current) => request.explicit
      ? { result, variableId, collectionId, name, modes: required.map((entry, index) => ({ name: entry.name,
        modeId: current.modeIds[index], ...(kind === 'COLOR' ? { color: entry.color } : { value: entry.number }) })) }
      : kind === 'COLOR' ? { result, variableId, collectionId, name, color: required[0].color }
        : { result, variableId, collectionId, name, value: required[0].number };
    const effects = [];
    let current = await state();
    if (current.matches.length) {
      const variableId = current.matches[0].id;
      await verify(current, variableId);
      guard();
      return summaryOf('reused', variableId, current.collection.id, current);
    }
    let stage = 'createVariable';
    guard();
    try {
      if (!current.collection) {
        guard();
        const effect = { operation: 'createCollection', name: collectionName, status: 'dispatched' };
        stage = 'createCollection';
        effects.push(effect);
        const created = await api.createCollection(collectionName);
        if (typeof created?.id === 'string') effect.returnedId = created.id.slice(0, 200);
        guard();
        string(created?.id, 'created native collection id', 200);
        if (current.collectionIds.has(created.id) || created.name !== collectionName) fail('Host did not return a fresh exact collection', 'CONFLICT');
        // The create receipt may precede mode initialization. Verify the collection by ID below.
        current = await state(created.id, true);
        if (current.matches.length) fail('Variable appeared while creating the collection', 'CONFLICT');
        if (request.explicit) { stage = 'configureModes'; current = await configureModes(api, current, required, effects, guard, state); }
      }
      const collectionId = current.collection.id, previousIds = current.ids, modeIds = current.modeIds;
      guard();
      // createVariable has no modeId: seed the host's first mode, then address every explicit mode by its ID.
      const first = request.explicit ? modeIds.indexOf(collectionModes(current.collection)[0].id) : 0;
      if (first < 0) fail('Native first mode changed before variable creation', 'CONFLICT');
      stage = 'createVariable';
      const effect = { operation: stage, collectionId, name, status: 'dispatched' };
      effects.push(effect);
      const created = await api.createVariable({ name, type: kind, collectionId, value: required[first].value });
      if (typeof created?.id === 'string') effect.returnedId = created.id.slice(0, 200);
      guard();
      string(created?.id, 'created native variable id', 200);
      if (previousIds.has(created.id)) fail('Host returned a preexisting variable from createVariable', 'CONFLICT');
      // createVariable documents modes as any[]; optional fields can be absent in a real receipt.
      // The fresh native read below is authoritative, so only an explicit contradiction fails here.
      if (created.collectionId !== collectionId || ('type' in created && created.type !== kind) || ('isExternal' in created && created.isExternal !== false))
        fail(`Created variable contradicts the requested local ${kind} in the exact collection`, 'CONFLICT');
      for (let index = 0; request.explicit && index < required.length; index++) {
        guard();
        const write = { operation: 'setVariableValue', variableId: created.id, modeId: modeIds[index], status: 'dispatched' };
        effects.push(write);
        stage = 'setVariableValue';
        await api.setVariableValue({ id: created.id, modeId: modeIds[index], value: required[index].value });
        guard();
      }
      stage = 'readState';
      try {
        current = await state(collectionId);
        stage = 'verifyReadback';
        try {
          await verify(current, created.id);
        } catch (first) {
          // A host may index a new variable on a later turn; one bounded re-read keeps a real success from being
          // reported as unknown. A genuine mismatch still fails on the retry.
          await new Promise(done => setTimeout(done, 150));
          stage = 'verifyRetry';
          current = await state(collectionId);
          await verify(current, created.id);
        }
      } catch (error) {
        if (!groupIdentityError(error)) throw error;
        stage = 'verifyByIdentity';
        current = await verifyById(created.id, collectionId);
      }
      guard();
      return summaryOf('created', created.id, collectionId, current);
    } catch (error) {
      if (!effects.length) throw error;
      throw Object.assign(new Error(`${label} variable creation result is unconfirmed; inspect native variables before any new write; never replay this command. No global undo or deletion was attempted.`),
        { code: 'RESULT_UNCONFIRMED', hint: `${stage}: ${errorText(error)}`.slice(0, 160), causeCode: /^[A-Z][A-Z0-9_]{0,63}$/.test(error?.code || '') ? error.code : STAGE_CODES[stage], resultConfirmed: false, safeToRetry: false, partialSideEffects: safeEffects(effects) });
    }
  }

  // Only a freshly created collection may gain its requested modes; an existing collection must already match exactly.
  async function configureModes(api, current, required, effects, guard, state) {
    // A freshly created collection may report no mode at all until the host finishes indexing it; that read throws
    // rather than returning empty, so catch it, retry a few turns, and only then surface the original reason.
    let firstError;
    const readModes = () => {
      try { return collectionModes(current.collection); }
      catch (error) { if (!firstError) firstError = error; return []; }
    };
    let modes = readModes();
    for (let attempt = 0; attempt < 3 && !modes.length; attempt++) {
      await new Promise(done => setTimeout(done, 150));
      current = await state(current.collection.id, true);
      modes = readModes();
    }
    if (!modes.length && firstError) throw firstError;
    if (modes.length !== 1) fail('New collection did not start with exactly one native mode', 'CONFLICT');
    if (modes[0].name !== required[0].name) {
      const rename = { operation: 'renameMode', collectionId: current.collection.id, modeId: modes[0].id, name: required[0].name, status: 'dispatched' };
      effects.push(rename);
      await api.renameMode(current.collection.id, modes[0].id, required[0].name);
      guard();
    }
    for (let index = 1; index < required.length; index++) {
      const effect = { operation: 'addMode', collectionId: current.collection.id, name: required[index].name, status: 'dispatched' };
      effects.push(effect);
      const added = await api.addMode(current.collection.id, required[index].name);
      if (typeof added?.id === 'string') effect.returnedId = added.id.slice(0, 200);
      guard();
      string(added?.id, 'created native mode id', 200);
      if (added.name !== required[index].name) fail('Host did not return the requested exact mode name', 'CONFLICT');
    }
    const verified = await state(current.collection.id);
    if (verified.modeIds.length !== required.length) fail('Requested modes were not confirmed on the new collection', 'CONFLICT');
    return verified;
  }

  async function ensureColorVariable(args, guard) { return ensureVariable(args, guard, 'COLOR'); }

  async function ensureNumberVariable(args, guard) { return ensureVariable(args, guard, 'NUMBER'); }

  // Public typings: setVariableReferenceInLayer takes a local id or a subscribed team library ukey for colors, numbers,
  // strings and bools alike, so every one of those families is listed here and accepted by its matching binder.
  const TEAM_STYLE_FAMILY = {
    'team-color': { family: 'colors', key: 'color', read: paintHex },
    'team-number': { family: 'numbers', key: 'value', read: plainNumber },
    'team-string': { family: 'strings', key: 'value', read: plainString },
    'team-boolean': { family: 'bools', key: 'value', read: plainBoolean },
  };
  // Typings leave each mode value untyped: anything unexpected stays null instead of being coerced into a token.
  function plainNumber(value) { return typeof value === 'number' && Number.isFinite(value) ? value : null; }
  function plainString(value) { return typeof value === 'string' && value.length <= 10000 ? value : null; }
  function plainBoolean(value) { return typeof value === 'boolean' ? value : null; }
  // Public typings: a team color value is Paint[], converted from the variable's floatData. Only an opaque literal is a hex.
  function paintHex(value) {
    const paint = Array.isArray(value) ? value[0] : value;
    const color = paint?.type === 'SOLID' ? paint.color : null;
    if (!color) return null;
    const channels = ['r', 'g', 'b'].map(key => color[key]);
    const exact = channels.every(v => Number.isFinite(v) && v >= 0 && v <= 1 && Math.abs(v - Math.round(v * 255) / 255) <= 1e-6);
    const alpha = Number.isFinite(color.a) ? color.a : 1;
    if (!exact || Math.abs(alpha - 1) > 1e-6) return null;
    return '#' + channels.map(v => Math.round(v * 255).toString(16).padStart(2, '0')).join('').toUpperCase();
  }

  async function teamStyleEntries(family, guard) {
    if (typeof mg.getTeamLibraryAsync !== 'function') fail('Host does not expose getTeamLibraryAsync', 'UNSUPPORTED_CAPABILITY');
    const libraries = resourceArray(await mg.getTeamLibraryAsync(), 'subscribed libraries');
    guard();
    const entries = [];
    let scanned = 0;
    for (const library of libraries) {
      // A library without this family is normal; only an oversized list stops the scan.
      for (const entry of Array.isArray(library?.style?.[family]) ? library.style[family] : []) {
        if (++scanned > RESOURCE_SCAN_LIMIT) fail(`Team library ${family} exceed the ${RESOURCE_SCAN_LIMIT} resource scan limit`, 'LIMIT_EXCEEDED');
        entries.push({ library, entry });
      }
    }
    return entries;
  }

  // Per-mode values, mirroring the local-token shape: one mode is a scalar, several stay a list.
  function teamStyleToken({ library, entry }, kind) {
    const { key, read } = TEAM_STYLE_FAMILY[kind];
    const modes = (Array.isArray(entry?.values) ? entry.values : [])
      .map(item => ({ name: String(item?.modeName ?? '').slice(0, 200), [key]: read(item?.value) }));
    return { ukey: String(entry?.ukey ?? ''), name: String(entry?.name ?? '').slice(0, 200),
      libraryId: String(library?.id ?? '').slice(0, 200), libraryName: String(library?.name ?? '').slice(0, 200),
      ...(catalogKey(entry?.collectionName) ? { collectionName: String(entry.collectionName).slice(0, 200) } : {}),
      ...(modes.length === 1 ? { [key]: modes[0][key] } : modes.length > 1 ? { modes } : {}) };
  }

  // The imported copy's id is unknown, so a team-library bind is verified against these documented mode values.
  function teamStyleValues(entry, kind) {
    const { read } = TEAM_STYLE_FAMILY[kind];
    return (Array.isArray(entry?.values) ? entry.values : []).map(item => read(item?.value)).filter(value => value !== null);
  }

  // A subscribed team library publishes design styles as well as variables. Only the families with a documented
  // node-level id field are offered: effects, text styles and grids have none, so they could not be read back.
  const TEAM_STYLE_TARGETS = {
    paints: { field: 'fillStyleId', strokeField: 'strokeFillStyleId', ignore: ['fills', 'strokes'], paint: true },
    strokeWidths: { field: 'strokeWidthStyleId', ignore: ['strokeWeight', 'strokeTopWeight', 'strokeRightWeight', 'strokeBottomWeight', 'strokeLeftWeight'] },
    cornerRadiuses: { field: 'cornerRadiusStyleId', ignore: ['cornerRadius', 'topLeftRadius', 'topRightRadius', 'bottomRightRadius', 'bottomLeftRadius'] },
    paddings: { field: 'paddingStyleId', ignore: ['paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft'],
      layoutIgnore: ['paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft'], reflow: true },
    spacings: { field: 'spacingStyleId', layoutIgnore: ['itemSpacing'] },
  };

  async function teamStyleLibraryEntries(guard) {
    if (typeof mg.getTeamLibraryAsync !== 'function') fail('Host does not expose getTeamLibraryAsync', 'UNSUPPORTED_CAPABILITY');
    const libraries = resourceArray(await mg.getTeamLibraryAsync(), 'subscribed libraries');
    guard();
    const families = Object.keys(TEAM_STYLE_TARGETS), entries = [];
    let scanned = 0;
    for (const library of libraries) {
      for (const family of families) {
        for (const entry of Array.isArray(library?.style?.[family]) ? library.style[family] : []) {
          if (++scanned > RESOURCE_SCAN_LIMIT) fail(`Team library styles exceed the ${RESOURCE_SCAN_LIMIT} resource scan limit`, 'LIMIT_EXCEEDED');
          entries.push({ library, family, entry });
        }
      }
    }
    return entries;
  }

  // One flat list across families: the ukey alone addresses the style, so callers never need to know its family.
  function teamStyleLibraryItem({ library, family, entry }) {
    const modevalue = Array.isArray(entry?.values) && entry.values.length === 1 ? entry.values[0]?.value : null;
    const color = TEAM_STYLE_TARGETS[family].paint && Array.isArray(modevalue) && modevalue.length === 1 ? paintHex(modevalue) : null;
    return { ukey: String(entry?.ukey ?? ''), name: String(entry?.name ?? '').slice(0, 200), family,
      libraryId: String(library?.id ?? '').slice(0, 200), libraryName: String(library?.name ?? '').slice(0, 200),
      ...(color ? { color } : {}) };
  }

  async function listResources(args, guard) {
    const teamKinds = [...Object.keys(TEAM_STYLE_FAMILY), 'team-style'];
    if (!['component', 'color', 'number', ...teamKinds].includes(args.kind)) fail(`kind must be component, color, number or ${teamKinds.join(', ')}`);
    if (own(args, 'variableId')) {
      if (!['color', 'number'].includes(args.kind) || ['query', 'offset', 'limit', 'componentUkey'].some(k => own(args, k))) fail('variableId requires color or number kind without search or pagination');
      const api = mg.variables;
      if (!['getVariableById', 'getCollectionById', 'getVariables', 'getGroupList'].every(k => typeof api?.[k] === 'function')) fail('Host cannot inspect local color details', 'UNSUPPORTED_CAPABILITY');
      const v = variableById(args.variableId), c = api.getCollectionById(v.collectionId);
      if (!c || c.id !== v.collectionId || c.isExternal !== false || !catalogKey(c.name)) fail('Local color collection not confirmed', 'RESOURCE_NOT_FOUND');
      const variables = resourceArray(api.getVariables({ collectionId: c.id }), 'collection variables');
      const matches = variables.filter(item => item.id === v.id && item.collectionId === c.id);
      if (matches.length !== 1 || matches[0].name !== v.name) fail('Local color identity changed', 'CONFLICT');

      // A read must not fail on a host that cannot describe its variable groups: the native name is the same exact
      // identity the list view reports, and this path never writes.
      let name;
      try { name = semanticVariableNames(variables, api.getGroupList(c.id)).get(v.id); }
      catch (error) { if (!groupIdentityError(error)) throw error; name = v.name; }
      const kind = v.type === 'NUMBER' ? 'number' : 'color';
      if (args.kind !== kind) fail(`variableId identifies a ${kind} variable, not kind=${args.kind}`);
      const values = collectionModes(c).map(mode => ({ name: mode.name,
        ...(kind === 'color' ? { color: colorValueInMode(v, mode.id) } : { value: numberInMode(c, v, mode.id) }) }));
      guard();
      if (values.length === 1) return { kind, variableId: v.id, collectionId: c.id, collectionName: c.name, name,
        ...(kind === 'color' ? { color: values[0].color } : { value: values[0].value }) };
      return { kind, variableId: v.id, collectionId: c.id, collectionName: c.name, name, modes: values };
    }
    if (own(args, 'componentUkey')) {
      if (args.kind !== 'component' || ['query', 'offset', 'limit'].some(k => own(args, k))) fail('componentUkey requires component kind without search or pagination');
      return componentDetails(args.componentUkey, guard);
    }
    const offset = own(args, 'offset') ? args.offset : 0, limit = own(args, 'limit') ? args.limit : 25;
    if (!Number.isInteger(offset) || offset < 0 || offset > RESOURCE_SCAN_LIMIT) fail('offset must be an integer in [0, 10000]');
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) fail('limit must be an integer in [1, 100]');
    let resources;
    if (args.kind === 'component') resources = await subscribedComponents(guard);
    else if (args.kind === 'team-style') resources = (await teamStyleLibraryEntries(guard)).map(teamStyleLibraryItem).filter(item => catalogKey(item.ukey));
    else if (TEAM_STYLE_FAMILY[args.kind]) {
      // Subscribed team libraries are the only place a bindable ukey exists; the local list cannot produce one.
      resources = (await teamStyleEntries(TEAM_STYLE_FAMILY[args.kind].family, guard))
        .map(entry => teamStyleToken(entry, args.kind)).filter(token => catalogKey(token.ukey));
    } else {
      if (typeof mg.variables?.getVariables !== 'function') fail('Host does not expose variables.getVariables', 'UNSUPPORTED_CAPABILITY');
      // Both native color families are listed: COLOR holds raw floatData, PAINT holds a native paint per mode. Asking
      // for COLOR alone silently hid every PAINT token and still reported hasMore:false.
      const types = args.kind === 'color' ? ['COLOR', 'PAINT'] : ['NUMBER'], accept = args.kind === 'color' ? localColorToken : localNumber;
      const variables = [];
      for (const type of types) { variables.push(...resourceArray(await mg.variables.getVariables({ type }), 'local variables')); guard(); }
      const seen = new Set();
      resources = variables.filter(variable => {
        if (!accept(variable) || seen.has(variable.id)) return false;
        seen.add(variable.id); return true;
      }).map(variable => ({ variableId: variable.id, name: String(variable.name ?? '').slice(0, 200),
        collectionId: String(variable.collectionId ?? '').slice(0, 200) }));
    }
    const query = (args.query ?? '').toLowerCase();
    // A library name is the only way to tell identically named tokens apart, so the query matches it too.
    const matches = resources.filter(resource => `${resource.name} ${resource.componentSetName ?? ''} ${resource.libraryName ?? ''}`.toLowerCase().includes(query));
    const hasMore = offset + limit < matches.length;
    guard();
    return { kind: args.kind, resources: matches.slice(offset, offset + limit), offset, limit, hasMore,
      ...(hasMore ? { nextOffset: offset + limit } : {}) };
  }

  function safeEffects(effects) {
    return effects.slice(0, 10).map(effect => Object.fromEntries(
      ['operation', 'status', 'returnedId', 'collectionId', 'modeId', 'variableId']
        .filter(key => typeof effect[key] === 'string' && effect[key].length <= 128)
        .map(key => [key, effect[key]]),
    ));
  }
  function unconfirmed(error, operation, id, undoAttempted = false) {
    throw Object.assign(new Error(`${operation} result is unconfirmed; inspect the canvas before any new write; never replay this command. ${undoAttempted ? 'Rollback was attempted but could not be confirmed.' : 'No global undo was attempted.'}`),
      { code: 'RESULT_UNCONFIRMED', hint: errorText(error).slice(0, 160), causeCode: /^[A-Z][A-Z0-9_]{0,63}$/.test(error?.code || '') ? error.code : undefined, resultConfirmed: false, safeToRetry: false });
  }
  // A host that refuses a property throws without a code before mutating; an unchanged readback proves that no reference
  // was set, so report a definite refusal instead of sending the caller to audit a write that never happened.
  function refusedOrUnconfirmed(error, operation, id, unchanged) {
    let refused = false;
    if (!/^[A-Z][A-Z0-9_]{0,63}$/.test(error?.code || '')) {
      try { refused = unchanged() === true; } catch { refused = false; }
    }
    if (!refused) unconfirmed(error, operation, id);
    throw Object.assign(new Error(`${operation} was refused by the host; the target property is unchanged and no variable reference was set.`),
      { code: 'UNSUPPORTED_CAPABILITY', hint: errorText(error).slice(0, 160) });
  }

  async function createComponentInstance(args, guard) {
    const page = currentPage(args.pageId);
    const parent = mg.getNodeById(args.parentId);
    let parentBefore;
    const checkParent = () => {
      guard(); structuralParent(parent, page, 'appendChild');
      const current = containerFingerprint(parent);
      if (parentBefore === undefined) parentBefore = current; // First pass sets the baseline this command compares against.
      else if (current !== parentBefore) fail('Parent changed; read it again before creating an instance', 'CONFLICT');
    };
    checkParent();
    if (typeof mg.importComponentByKeyAsync !== 'function') fail('Host does not expose importComponentByKeyAsync', 'UNSUPPORTED_CAPABILITY');
    const components = await subscribedComponents(guard);
    checkParent();
    if (!components.some(component => component.componentUkey === args.componentUkey)) fail('componentUkey must exactly match a subscribed concrete COMPONENT', 'RESOURCE_NOT_FOUND');
    let instance, createdInstance;
    try {
      const component = await mg.importComponentByKeyAsync(args.componentUkey);
      checkParent();
      // Imported library components are remote; only their documented instance factory is needed here.
      if (component == null) fail(`importComponentByKeyAsync returned ${component}; createInstance was not called`, 'UNSUPPORTED_CAPABILITY');
      const factory = component.createInstance;
      if (typeof factory !== 'function') fail(`importComponentByKeyAsync returned ${typeof component}; createInstance is ${typeof factory}; createInstance was not called`, 'UNSUPPORTED_CAPABILITY');
      mg.commitUndo();
      instance = factory.call(component);
      if (!instance || instance.type !== 'INSTANCE' || instance.removed || typeof instance.id !== 'string') fail('Host did not return a new native instance', 'UNSUPPORTED_CAPABILITY');
      // A successful native createInstance returns a fresh object; no await follows before cleanup.
      createdInstance = instance;
      parent.appendChild(instance);
      guard(); structuralParent(parent, page, 'appendChild'); assertScopedNode(instance, page);
      if (instance.type !== 'INSTANCE' || instance.parent !== parent || parent.children[parent.children.length - 1]?.id !== instance.id) fail('Host did not append a native instance to the authorized parent', 'UNSUPPORTED_CAPABILITY');
      const value = { pageId: page.id, id: instance.id, parentId: parent.id, componentUkey: args.componentUkey,
        node: nodeDetails(instance) };
      mg.commitUndo();
      return value;
    } catch (error) {
      let cleanup = 'No confirmed new instance reference is available for cleanup';
      if (createdInstance) {
        try {
          if (!createdInstance.removed) {
            if (typeof createdInstance.remove !== 'function') fail('Host does not expose instance remove', 'UNSUPPORTED_CAPABILITY');
            createdInstance.remove();
          }
          if (!createdInstance.removed) fail('Host did not confirm instance removal', 'UNSUPPORTED_CAPABILITY');
          cleanup = `Created instance ${createdInstance.id} removed`;
        } catch (cleanupError) { cleanup = `Instance ${createdInstance.id} cleanup failed: ${errorText(cleanupError)}`; }
      }
      const diagnostic = Object.assign(new Error(`${errorText(error)}; ${cleanup}; imported component/file cache may remain`), { code: error.code });
      unconfirmed(diagnostic, 'Component import/instance creation', instance?.id);
    }
  }

  // A subscribed team token is addressed by ukey: the host imports it into this file on bind, so the precondition is a
  // catalog entry and the outcome is a new reference rather than an id match. Colors, numbers, strings and bools all
  // reach the same setter, so one lookup serves every family instead of a per-family copy.
  async function teamLibraryEntry(ukey, kind, guard) {
    const entries = await teamStyleEntries(TEAM_STYLE_FAMILY[kind].family, guard);
    return entries.find(candidate => candidate.entry?.ukey === ukey) ?? null;
  }

  const VARIABLE_FAMILIES = { COLOR: localColor, NUMBER: localNumber, BOOLEAN: localBoolean, STRING: localString };
  const TEAM_KINDS = { COLOR: 'team-color', NUMBER: 'team-number', BOOLEAN: 'team-boolean', STRING: 'team-string' };

  // One resolver for every bindable family: a local id first, then a subscribed team library ukey, nothing else.
  async function resolveBinding(variableId, family, guard) {
    if (typeof mg.variables?.getVariableById !== 'function' || typeof mg.variables?.setVariableReferenceInLayer !== 'function') {
      fail('Host does not expose native variable lookup/binding', 'UNSUPPORTED_CAPABILITY');
    }
    const variable = mg.variables.getVariableById(variableId);
    if (VARIABLE_FAMILIES[family](variable) && variable.id === variableId) return { source: 'file', id: variableId, family };
    if (!catalogKey(variableId)) fail(`variableId must be a local ${family} variable id or a subscribed team library ukey`, 'RESOURCE_NOT_FOUND');
    const entry = await teamLibraryEntry(variableId, TEAM_KINDS[family], guard);
    if (!entry) fail(`variableId must exactly identify a local ${family} variable or a ${family} token in a subscribed team library`, 'RESOURCE_NOT_FOUND');
    return { source: 'team-library', id: variableId, family, kind: TEAM_KINDS[family], entry };
  }

  // The variable or the library can change while the bind is in flight; re-resolve it before trusting the readback.
  async function recheckBinding(binding, guard) {
    if (binding.source === 'file') {
      const variable = mg.variables.getVariableById(binding.id);
      if (!VARIABLE_FAMILIES[binding.family](variable) || variable.id !== binding.id) {
        fail(`variableId must exactly identify a local nonexternal ${binding.family} variable; it is no longer one`, 'RESOURCE_NOT_FOUND');
      }
      return;
    }
    if (!(await teamLibraryEntry(binding.id, binding.kind, guard))) {
      fail('variableId no longer identifies a token in a subscribed team library', 'RESOURCE_NOT_FOUND');
    }
  }

  // Documented fill addressing: index selects the paint, gradientStopIndex then selects one stop inside that gradient.
  function colorTarget(node, index, stopIndex) {
    if (!Number.isInteger(index) || index < 0 || index > 2147483647) fail('index must be a nonnegative integer');
    if (!Array.isArray(node.fills) || index >= node.fills.length) fail('index must identify an existing fill');
    const fill = node.fills[index];
    if (stopIndex === undefined) {
      if (fill?.type !== 'SOLID') fail('index must identify an existing SOLID fill');
      return fill;
    }
    if (!Number.isInteger(stopIndex) || stopIndex < 0 || stopIndex > 2147483647) fail('gradientStopIndex must be a nonnegative integer');
    if (!GRADIENT_TYPES.includes(fill?.type)) fail('gradientStopIndex requires a gradient fill at index');
    if (!Array.isArray(fill.gradientStops) || stopIndex >= fill.gradientStops.length) fail('gradientStopIndex must identify an existing gradient stop');
    return fill.gradientStops[stopIndex];
  }
  // Documented stroke addressing: index selects the stroke paint; there is no gradient-stop variant for strokes.
  function strokeTarget(node, index) {
    if (!Number.isInteger(index) || index < 0 || index > 2147483647) fail('index must be a nonnegative integer');
    if (!Array.isArray(node.strokes) || index >= node.strokes.length) fail('index must identify an existing stroke');
    const stroke = node.strokes[index];
    if (stroke?.type !== 'SOLID') fail('index must identify an existing SOLID stroke');
    return stroke;
  }

  async function bindColorVariable(args, guard) {
    const page = currentPage(args.pageId);
    const node = mg.getNodeById(args.id);
    assertScopedNode(node, page);
    if (!ORDINARY_TYPES.includes(node.type)) fail('Color binding only supports ordinary frame, rectangle and text layers');
    ordinaryAncestors(node.parent, page);
    // Documented stroke color binding: strokeProperty 'color' with the stroke index, never a gradient stop.
    const stroke = args.target === 'stroke';
    if (stroke && args.gradientStopIndex !== undefined) fail('gradientStopIndex is only valid for fill targets');
    const slot = stroke ? strokeTarget(node, args.index) : colorTarget(node, args.index, args.gradientStopIndex);
    const previousReference = slot?.colorStyleId;
    const binding = await resolveBinding(args.variableId, 'COLOR', guard);
    const isLocal = binding.source === 'file';
    guard();
    const mask = { id: node.id, index: args.index, stopIndex: args.gradientStopIndex, stroke };
    // MasterGo may replace the target paint ID when resolving its variable reference.
    const stableBefore = nodeFingerprint(node, mask);
    const reference = stroke ? { strokeProperty: 'color', index: args.index } : { baseProperty: 'fillColor', index: args.index };
    if (!stroke && args.gradientStopIndex !== undefined) reference.gradientStopIndex = args.gradientStopIndex;
    mg.commitUndo();
    try {
      await mg.variables.setVariableReferenceInLayer({ id: binding.id, layerId: node.id, ...reference });
      guard();
      // Resolving a variable reference may swap the host node proxy; re-read before verifying.
      const current = mg.getNodeById(node.id);
      assertScopedNode(current, page); ordinaryAncestors(current.parent, page);
      // The variable or the library may change while the bind is in flight; re-resolve before trusting the readback.
      await recheckBinding(binding, guard);
      if (nodeFingerprint(current, mask) !== stableBefore) fail('Node or parent context changed during binding', 'CONFLICT');
      const bound = (stroke ? strokeTarget(current, args.index) : colorTarget(current, args.index, args.gradientStopIndex))?.colorStyleId;
      // A local id must read back exactly. A team library ukey lands as the imported copy, so the only usable evidence
      // is that the reference changed: an unchanged one is either that import already in place or a host no-op.
      const confirmed = isLocal ? bound === binding.id : catalogKey(bound) && bound !== previousReference;
      if (!confirmed) fail('Host did not confirm the native color variable reference', 'UNSUPPORTED_CAPABILITY');
      const value = { pageId: page.id, id: current.id, variableId: binding.id, index: args.index,
        target: stroke ? 'stroke' : 'fill',
        ...(args.gradientStopIndex === undefined ? {} : { gradientStopIndex: args.gradientStopIndex }),
        variableSource: binding.source, colorStyleId: bound, node: nodeDetails(current) };
      mg.commitUndo();
      return value;
    } catch (error) {
      refusedOrUnconfirmed(error, 'Color binding', node.id, () => (stroke
        ? strokeTarget(mg.getNodeById(node.id), args.index)
        : colorTarget(mg.getNodeById(node.id), args.index, args.gradientStopIndex))?.colorStyleId === previousReference);
    }
  }

  function variableById(id) {
    const variable = mg.variables.getVariableById(id);
    if ((!localColorToken(variable) && !localNumber(variable)) || variable.id !== id) {
      fail('variableId must exactly identify a local COLOR, PAINT or NUMBER variable to read its details', 'RESOURCE_NOT_FOUND');
    }
    return variable;
  }


  // Public docs: getVariables({ resolve }) is the documented numeric readback; never guess an undocumented raw shape.
  function numberInMode(collection, variable, modeId) {
    if (typeof mg.variables?.getVariables !== 'function') return null;
    const values = resolvedNumbers(mg.variables.getVariables({ collectionId: collection.id, resolve: { modeId } })).get(variable.id);
    return values?.get(modeId) ?? null;
  }

  // Public docs: legal values per property family; a numeric target binds a local NUMBER variable or a team ukey.
  const NUMBER_TARGETS = {
    'padding:all': { arg: 'paddingProperty', value: 'all', fields: ['paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft'] },
    'padding:topBottom': { arg: 'paddingProperty', value: 'topBottom', fields: ['paddingTop', 'paddingBottom'] },
    'padding:leftRight': { arg: 'paddingProperty', value: 'leftRight', fields: ['paddingLeft', 'paddingRight'] },
    'padding:top': { arg: 'paddingProperty', value: 'top', fields: ['paddingTop'] },
    'padding:right': { arg: 'paddingProperty', value: 'right', fields: ['paddingRight'] },
    'padding:bottom': { arg: 'paddingProperty', value: 'bottom', fields: ['paddingBottom'] },
    'padding:left': { arg: 'paddingProperty', value: 'left', fields: ['paddingLeft'] },
    'radius:all': { arg: 'radiusProperty', value: 'all', fields: ['topLeftRadius', 'topRightRadius', 'bottomRightRadius', 'bottomLeftRadius'], ignore: ['cornerRadius'] },
    'radius:topLeft': { arg: 'radiusProperty', value: 'topLeft', fields: ['topLeftRadius'], ignore: ['cornerRadius'] },
    'radius:topRight': { arg: 'radiusProperty', value: 'topRight', fields: ['topRightRadius'], ignore: ['cornerRadius'] },
    'radius:bottomRight': { arg: 'radiusProperty', value: 'bottomRight', fields: ['bottomRightRadius'], ignore: ['cornerRadius'] },
    'radius:bottomLeft': { arg: 'radiusProperty', value: 'bottomLeft', fields: ['bottomLeftRadius'], ignore: ['cornerRadius'] },
    'dimension:width': { arg: 'dimensionProperty', value: 'width', fields: ['width'], ignore: ['width'] },
    'dimension:height': { arg: 'dimensionProperty', value: 'height', fields: ['height'], ignore: ['height'] },
    'dimension:maxWidth': { arg: 'dimensionProperty', value: 'maxWidth', fields: ['maxWidth'], ignore: ['width'] },
    'dimension:maxHeight': { arg: 'dimensionProperty', value: 'maxHeight', fields: ['maxHeight'], ignore: ['height'] },
    'dimension:minWidth': { arg: 'dimensionProperty', value: 'minWidth', fields: ['minWidth'], ignore: ['width'] },
    'dimension:minHeight': { arg: 'dimensionProperty', value: 'minHeight', fields: ['minHeight'], ignore: ['height'] },
    'opacity': { arg: 'baseProperty', value: 'opacity', fields: ['opacity'], ignore: ['opacity'] },
    // Documented stroke widths: all is the shorthand, the four sides are independent native fields.
    'stroke:all': { arg: 'strokeProperty', value: 'all', fields: ['strokeWeight'], ignore: ['strokeWeight'] },
    'stroke:top': { arg: 'strokeProperty', value: 'top', fields: ['strokeTopWeight'], ignore: ['strokeTopWeight'] },
    'stroke:right': { arg: 'strokeProperty', value: 'right', fields: ['strokeRightWeight'], ignore: ['strokeRightWeight'] },
    'stroke:bottom': { arg: 'strokeProperty', value: 'bottom', fields: ['strokeBottomWeight'], ignore: ['strokeBottomWeight'] },
    'stroke:left': { arg: 'strokeProperty', value: 'left', fields: ['strokeLeftWeight'], ignore: ['strokeLeftWeight'] },
    // Documented effect members: blur is the effect radius and x/y live on the effect offset.
    'effect:x': { arg: 'effectProperty', value: 'x', indexed: true, read: (node, index) => node.effects?.[index]?.offset?.x, ignore: ['effects'] },
    'effect:y': { arg: 'effectProperty', value: 'y', indexed: true, read: (node, index) => node.effects?.[index]?.offset?.y, ignore: ['effects'] },
    'effect:blur': { arg: 'effectProperty', value: 'blur', indexed: true, read: (node, index) => node.effects?.[index]?.radius, ignore: ['effects'] },
    'effect:spread': { arg: 'effectProperty', value: 'spread', indexed: true, read: (node, index) => node.effects?.[index]?.spread, ignore: ['effects'] },
    'fontSize': { arg: 'textProperty', value: 'fontSize', text: 'fontSize', ignore: ['width', 'height', 'textStyles'] },
    'lineHeight': { arg: 'textProperty', value: 'lineHeight', text: 'lineHeight', ignore: ['width', 'height', 'textStyles'] },
    'letterSpacing': { arg: 'textProperty', value: 'letterSpacing', text: 'letterSpacing', ignore: ['width', 'height', 'textStyles'] },
    'paragraphSpacing': { arg: 'textProperty', value: 'paragraphSpacing', text: 'paragraphSpacing', ignore: ['height', 'textStyles'] },
    'fontWeight': { arg: 'textProperty', value: 'fontWeight', text: 'fontWeight', ignore: ['width', 'height', 'textStyles'] },
  };

  // Public docs: text style lives per segment in textStyles[].textStyle; mixed segments cannot confirm one value.
  function textMetric(node, key) {
    const segments = Array.isArray(node.textStyles) ? node.textStyles : [];
    if (!segments.length) return null;
    const values = [];
    for (const segment of segments) {
      const style = segment?.textStyle;
      if (!style) return null;
      let value;
      if (key === 'fontSize') value = style.fontSize;
      else if (key === 'fontWeight') value = style.fontWeight;
      else if (key === 'lineHeight') value = typeof style.lineHeightByPx === 'number' ? style.lineHeightByPx : style.lineHeight?.value;
      else if (key === 'letterSpacing') value = style.letterSpacing?.value;
      else if (key === 'paragraphSpacing') value = node.paragraphSpacing;
      if (typeof value !== 'number' || !Number.isFinite(value)) return null;
      values.push(value);
    }
    return values.every(value => Math.abs(value - values[0]) <= 1e-6) ? values[0] : null;
  }

  function targetValue(node, target, index) {
    if (target.text) return textMetric(node, target.text);
    if (target.read) {
      const value = target.read(node, index);
      return typeof value === 'number' && Number.isFinite(value) ? value : null;
    }
    const values = target.fields.map(field => node[field]);
    if (values.some(value => typeof value !== 'number' || !Number.isFinite(value))) return null;
    return values.every(value => Math.abs(value - values[0]) <= 1e-4) ? values[0] : null;
  }

  async function bindNumberVariable(args, guard) {
    const page = currentPage(args.pageId);
    const target = NUMBER_TARGETS[args.target];
    if (!target) fail(`target must be one of ${Object.keys(NUMBER_TARGETS).join(', ')}`);
    const node = mg.getNodeById(args.id);
    assertScopedNode(node, page);
    if (!ORDINARY_TYPES.includes(node.type)) fail('Numeric binding only supports ordinary frame, rectangle and text layers');
    ordinaryAncestors(node.parent, page);
    if (target.text && node.type !== 'TEXT') fail('Text property targets require a TEXT layer');
    // Effect targets address one entry of the native effects array; everything else is a node-level field.
    let index;
    if (target.indexed) {
      index = args.effectIndex;
      if (!Number.isInteger(index) || index < 0 || index > 2147483647) fail('effectIndex must be a nonnegative integer for effect targets');
      if (!Array.isArray(node.effects) || index >= node.effects.length) fail('effectIndex must identify an existing effect');
    }
    requireVariableApi();
    const binding = await resolveBinding(args.variableId, 'NUMBER', guard);
    const before = targetValue(node, target, index);
    if (before === null) fail('The target property is mixed or not readable on this layer; binding cannot be verified', 'UNSUPPORTED_CAPABILITY');
    guard();
    const mask = { id: node.id, ignore: target.ignore,
      padding: target.arg === 'paddingProperty' ? target.fields : undefined,
      reflow: ['paddingProperty', 'dimensionProperty'].includes(target.arg) && ['HORIZONTAL', 'VERTICAL'].includes(node.flexMode) };
    const stableBefore = nodeFingerprint(node, mask);
    mg.commitUndo();
    try {
      await mg.variables.setVariableReferenceInLayer({ id: binding.id, layerId: node.id, [target.arg]: target.value, ...(target.indexed ? { index } : {}) });
      guard();
      const current = mg.getNodeById(args.id);
      assertScopedNode(current, page); ordinaryAncestors(current.parent, page);
      await recheckBinding(binding, guard);
      if (nodeFingerprint(current, mask) !== stableBefore) fail('Unrelated layer or parent state changed during binding', 'CONFLICT');
      const after = targetValue(current, target, index);
      if (after === null) fail('The target property is not readable after binding', 'UNSUPPORTED_CAPABILITY');
      let modeId = null;
      if (binding.source === 'file') {
        const variable = mg.variables.getVariableById(binding.id);
        const modes = resourceArray(mg.variables.getLayerVariableModes(current.id), 'layer variable modes').filter(entry => entry?.collectionId === variable.collectionId);
        const bound = mg.variables.getLayerVariableValue(binding.id, current.id);
        if (modes.length !== 1 || !bound || bound.status !== 'resolved' || !Number.isFinite(bound.value) ||
            !bound.resolvedModeId || modes[0].modeId !== bound.resolvedModeId) fail('Effective numeric value or mode was not confirmed on this layer', 'UNSUPPORTED_CAPABILITY');
        if (Math.abs(after - bound.value) > 1e-4) fail('Layer property does not match the resolved variable value', 'UNSUPPORTED_CAPABILITY');
        modeId = bound.resolvedModeId;
      } else {
        // The imported copy's id is unknown, so the library token's own documented mode values are the reference.
        const documented = teamStyleValues(binding.entry.entry, binding.kind);
        if (!documented.length) fail('The team library token exposes no readable value, so this bind cannot be verified', 'UNSUPPORTED_CAPABILITY');
        if (!documented.some(value => Math.abs(value - after) <= 1e-4)) fail('Layer property does not match any documented team library value', 'UNSUPPORTED_CAPABILITY');
      }
      if (Math.abs(before - after) <= 1e-4) fail('Property value was already equal; the host does not expose a property-specific numeric reference', 'UNSUPPORTED_CAPABILITY');
      const value = { pageId: page.id, id: current.id, variableId: binding.id, target: args.target, value: after,
        variableSource: binding.source, verifiedBy: 'property-value-change', ...(modeId ? { modeId } : {}), node: nodeDetails(current) };
      mg.commitUndo();
      return value;
    } catch (error) {
      refusedOrUnconfirmed(error, 'Numeric binding', node.id, () => {
        const now = targetValue(mg.getNodeById(args.id), target, index);
        return now !== null && Math.abs(now - before) <= 1e-4;
      });
    }
  }


  function requireVariableApi() {
    for (const method of ['getVariableById', 'setVariableReferenceInLayer', 'getLayerVariableModes', 'getLayerVariableValue']) {
      if (typeof mg.variables?.[method] !== 'function') fail(`Host does not expose variables.${method}`, 'UNSUPPORTED_CAPABILITY');
    }
  }

  function ordinaryLayer(args, operation) {
    const page = currentPage(args.pageId);
    const node = mg.getNodeById(args.id);
    assertScopedNode(node, page);
    if (!ORDINARY_TYPES.includes(node.type)) fail(`${operation} only supports ordinary frame, rectangle and text layers`);
    ordinaryAncestors(node.parent, page);
    return { page, node };
  }

  // BOOLEAN tokens come from the editor or a subscribed team library; this binds one and proves the value on the layer.
  async function bindBooleanVariable(args, guard) {
    if (args.target !== 'visible') fail('target must be visible');
    const { page, node } = ordinaryLayer(args, 'Boolean binding');
    requireVariableApi();
    const binding = await resolveBinding(args.variableId, 'BOOLEAN', guard);
    if (typeof node.isVisible !== 'boolean') fail('Host does not expose native isVisible', 'UNSUPPORTED_CAPABILITY');
    const before = node.isVisible;
    guard();
    const mask = { id: node.id, ignore: ['isVisible'] };
    const stableBefore = nodeFingerprint(node, mask);
    mg.commitUndo();
    try {
      await mg.variables.setVariableReferenceInLayer({ id: binding.id, layerId: node.id, baseProperty: 'visible' });
      guard();
      const current = mg.getNodeById(node.id);
      assertScopedNode(current, page); ordinaryAncestors(current.parent, page);
      await recheckBinding(binding, guard);
      if (nodeFingerprint(current, mask) !== stableBefore) fail('Unrelated layer or parent state changed during binding', 'CONFLICT');
      const after = current.isVisible;
      if (binding.source === 'file') {
        const bound = mg.variables.getLayerVariableValue(binding.id, current.id);
        if (!bound || bound.status !== 'resolved' || typeof bound.value !== 'boolean' || bound.value !== after) {
          fail('Effective boolean value was not confirmed on this layer', 'UNSUPPORTED_CAPABILITY');
        }
      } else {
        // The imported copy's id is unknown, so the library token's own documented mode values are the reference.
        const documented = teamStyleValues(binding.entry.entry, binding.kind);
        if (!documented.length) fail('The team library token exposes no readable value, so this bind cannot be verified', 'UNSUPPORTED_CAPABILITY');
        if (!documented.includes(after)) fail('Layer visibility does not match any documented team library value', 'UNSUPPORTED_CAPABILITY');
      }
      if (before === after) fail('Visibility was already equal; the host does not expose a property-specific boolean reference', 'UNSUPPORTED_CAPABILITY');
      const value = { pageId: page.id, id: current.id, variableId: binding.id, target: args.target, value: after,
        variableSource: binding.source, verifiedBy: 'property-value-change', node: nodeDetails(current) };
      mg.commitUndo();
      return value;
    } catch (error) {
      refusedOrUnconfirmed(error, 'Boolean binding', node.id, () => mg.getNodeById(args.id).isVisible === before);
    }
  }

  // STRING binding is the one place with an exact native reference field, so no value comparison is needed.
  async function bindStringVariable(args, guard) {
    if (args.target !== 'textContent') fail('target must be textContent');
    const { page, node } = ordinaryLayer(args, 'String binding');
    if (node.type !== 'TEXT') fail('textContent requires a TEXT layer');
    requireVariableApi();
    const binding = await resolveBinding(args.variableId, 'STRING', guard);
    const previousReference = node.textContentStyleId;
    guard();
    // A STRING variable legitimately rewrites the visible text, so the text is not treated as unrelated drift here.
    const mask = { id: node.id, ignore: ['characters'] };
    const stableBefore = nodeFingerprint(node, mask);
    mg.commitUndo();
    try {
      await mg.variables.setVariableReferenceInLayer({ id: binding.id, layerId: node.id, textProperty: 'textContent' });
      guard();
      const current = mg.getNodeById(node.id);
      assertScopedNode(current, page); ordinaryAncestors(current.parent, page);
      await recheckBinding(binding, guard);
      if (nodeFingerprint(current, mask) !== stableBefore) fail('Unrelated layer or parent state changed during binding', 'CONFLICT');
      // A local id must read back exactly; a team ukey lands as the imported copy, so the reference must have changed.
      const reference = current.textContentStyleId;
      const confirmed = binding.source === 'file' ? reference === binding.id : catalogKey(reference) && reference !== previousReference;
      if (!confirmed) fail('Host did not confirm the native textContentStyleId reference', 'UNSUPPORTED_CAPABILITY');
      const value = { pageId: page.id, id: current.id, variableId: binding.id, target: args.target,
        characterCount: String(current.characters ?? '').length, variableSource: binding.source,
        verifiedBy: 'textContentStyleId', node: nodeDetails(current) };
      mg.commitUndo();
      return value;
    } catch (error) { refusedOrUnconfirmed(error, 'String binding', node.id, () => mg.getNodeById(args.id).textContentStyleId === previousReference); }
  }

  // Unlink is offered only where the cleared reference is readable afterwards; other families would be blind writes.
  const UNLINK_TARGETS = {
    'fill:color': { arg: 'baseProperty', value: 'fillColor', indexed: 'paint' },
    'stroke:color': { arg: 'strokeProperty', value: 'color', indexed: 'stroke' },
    'textContent': { arg: 'textProperty', value: 'textContent' },
  };

  function referenceAt(node, target, index, stopIndex) {
    if (target.arg === 'baseProperty') {
      const fill = Array.isArray(node.fills) ? node.fills[index] : undefined;
      if (!fill) return undefined;
      return Number.isInteger(stopIndex) ? fill.gradientStops?.[stopIndex]?.colorStyleId : fill.colorStyleId;
    }
    if (target.arg === 'strokeProperty') return (Array.isArray(node.strokes) ? node.strokes[index] : undefined)?.colorStyleId;
    return node.textContentStyleId;
  }

  async function unlinkVariableReference(args, guard) {
    const target = UNLINK_TARGETS[args.target];
    if (!target) fail(`target must be one of ${Object.keys(UNLINK_TARGETS).join(', ')}`);
    const { page, node } = ordinaryLayer(args, 'Reference unlink');
    if (target.indexed && (!Number.isInteger(args.index) || args.index < 0 || args.index > 2147483647)) {
      fail('index must be a nonnegative integer for this target');
    }
    if (args.target !== 'fill:color' && args.gradientStopIndex !== undefined) fail('gradientStopIndex is only valid for fill:color');
    if (args.gradientStopIndex !== undefined && (!Number.isInteger(args.gradientStopIndex) || args.gradientStopIndex < 0 || args.gradientStopIndex > 2147483647)) {
      fail('gradientStopIndex must be a nonnegative integer');
    }
    if (target.arg === 'textProperty' && node.type !== 'TEXT') fail('textContent requires a TEXT layer');
    if (typeof mg.variables?.unlinkVariableReferenceInLayer !== 'function') fail('Host does not expose variables.unlinkVariableReferenceInLayer', 'UNSUPPORTED_CAPABILITY');
    const before = referenceAt(node, target, args.index, args.gradientStopIndex);
    if (!catalogKey(before)) fail('No variable reference was found on that property', 'RESOURCE_NOT_FOUND');
    guard();
    mg.commitUndo();
    try {
      const options = { layerId: node.id, [target.arg]: target.value };
      if (target.indexed) options.index = args.index;
      if (args.gradientStopIndex !== undefined) options.gradientStopIndex = args.gradientStopIndex;
      await mg.variables.unlinkVariableReferenceInLayer(options);
      guard();
      const current = mg.getNodeById(node.id);
      assertScopedNode(current, page); ordinaryAncestors(current.parent, page);
      if (catalogKey(referenceAt(current, target, args.index, args.gradientStopIndex))) {
        fail('Host did not clear the native variable reference', 'UNSUPPORTED_CAPABILITY');
      }
      const value = { pageId: page.id, id: current.id, target: args.target, removedVariableId: before,
        ...(target.indexed ? { index: args.index } : {}),
        ...(args.gradientStopIndex === undefined ? {} : { gradientStopIndex: args.gradientStopIndex }),
        verifiedBy: 'reference-cleared', node: nodeDetails(current) };
      mg.commitUndo();
      return value;
    } catch (error) { unconfirmed(error, 'Reference unlink', node.id); }
  }


  // Team library styles are imported into this file and then assigned through the layer's own style id. Unlike a variable
  // reference, that id stays readable afterwards, so this confirmation is exact rather than value-based.
  async function applyTeamStyle(args, guard) {
    const { page, node } = ordinaryLayer(args, 'Team style apply');
    if (args.target !== undefined && !['fill', 'stroke'].includes(args.target)) fail('target must be fill or stroke');
    if (typeof mg.importStyleByKeyAsync !== 'function') fail('Host does not expose importStyleByKeyAsync', 'UNSUPPORTED_CAPABILITY');
    if (!catalogKey(args.ukey)) fail('ukey must be a subscribed team library style key', 'RESOURCE_NOT_FOUND');
    const match = (await teamStyleLibraryEntries(guard)).find(candidate => candidate.entry?.ukey === args.ukey);
    if (!match) fail('ukey must exactly identify a style in a subscribed team library', 'RESOURCE_NOT_FOUND');
    const target = TEAM_STYLE_TARGETS[match.family], stroke = args.target === 'stroke';
    const field = stroke ? target.strokeField : target.field;
    if (!field) fail(`family ${match.family} has no stroke variant; apply it without target`, 'INVALID_ARGUMENT');
    if (typeof node[field] !== 'string') fail(`This layer type does not expose ${field}`, 'UNSUPPORTED_CAPABILITY');
    // Assigning a paint style rewrites the paint array, so an existing variable reference would vanish silently.
    if (target.paint) {
      const paints = (stroke ? node.strokes : node.fills) || [];
      const referenced = Array.isArray(paints) && paints.some(paint => catalogKey(paint?.colorStyleId) ||
        (Array.isArray(paint?.gradientStops) && paint.gradientStops.some(stop => catalogKey(stop?.colorStyleId))));
      if (referenced) fail('a paint on this layer already carries a variable reference; use unlink_variable_reference or bind_color_variable instead', 'BOUND_COLOR');
    }
    guard();
    const mask = { id: node.id, ignore: target.ignore, layoutIgnore: target.layoutIgnore,
      reflow: !!target.reflow && ['HORIZONTAL', 'VERTICAL'].includes(node.flexMode) };
    const stableBefore = nodeFingerprint(node, mask);
    mg.commitUndo();
    try {
      const style = await mg.importStyleByKeyAsync(args.ukey);
      guard();
      const current = mg.getNodeById(node.id);
      assertScopedNode(current, page); ordinaryAncestors(current.parent, page);
      if (!catalogKey(style?.id)) fail('Host did not return an imported style id', 'UNSUPPORTED_CAPABILITY');
      if (target.paint) {
        // Re-check after the await: a reference that landed during the import would be wiped by the style id.
        const paints = (stroke ? current.strokes : current.fills) || [];
        if (Array.isArray(paints) && paints.some(paint => catalogKey(paint?.colorStyleId) ||
          (Array.isArray(paint?.gradientStops) && paint.gradientStops.some(stop => catalogKey(stop?.colorStyleId))))) {
          fail('a paint gained a variable reference while the style was being imported', 'CONFLICT');
        }
      }
      if (current[field] !== style.id) current[field] = style.id;
      guard();
      const after = mg.getNodeById(node.id);
      assertScopedNode(after, page);
      if (after[field] !== style.id) fail('Host did not confirm the applied style id', 'UNSUPPORTED_CAPABILITY');
      if (nodeFingerprint(after, mask) !== stableBefore) fail('Unrelated layer or parent state changed while applying the style', 'CONFLICT');
      const value = { pageId: page.id, id: after.id, ukey: args.ukey, family: match.family, field,
        ...(stroke ? { target: 'stroke' } : {}), styleId: style.id,
        libraryId: String(match.library?.id ?? '').slice(0, 200), libraryName: String(match.library?.name ?? '').slice(0, 200),
        verifiedBy: 'style-id', node: nodeDetails(after) };
      mg.commitUndo();
      return value;
    } catch (error) { unconfirmed(error, 'Team style apply', node.id); }
  }

  // Page-level switch only: the collection default would silently change every page.
  function setVariableMode(args, guard) {
    const page = currentPage(args.pageId);
    const collectionName = exactName(args.collectionName, 'collectionName'), modeName = exactName(args.modeName, 'modeName');
    for (const method of ['getCollections', 'setPageVariableMode']) {
      if (typeof mg.variables?.[method] !== 'function') fail(`Host does not expose variables.${method}`, 'UNSUPPORTED_CAPABILITY');
    }
    const collections = resourceArray(mg.variables.getCollections(true), 'native collections')
      .filter(collection => collection?.name === collectionName && collection.isExternal !== true);
    if (collections.length > 1) fail('Duplicate exact local collection names', 'CONFLICT');
    if (!collections.length) fail(`Local collection ${collectionName} not found`, 'RESOURCE_NOT_FOUND');
    const collection = collections[0], matched = collectionModes(collection).filter(mode => mode.name === modeName);
    if (matched.length !== 1) fail(matched.length ? 'Duplicate native mode names' : `Mode ${modeName} not found in collection ${collectionName}`, 'RESOURCE_NOT_FOUND');
    const probe = own(args, 'probeLayerId') ? mg.getNodeById(args.probeLayerId) : null;
    if (own(args, 'probeLayerId')) assertScopedNode(probe, page);
    const readModes = () => {
      if (!probe || typeof mg.variables.getLayerVariableModes !== 'function') return null;
      return resourceArray(mg.variables.getLayerVariableModes(probe.id), 'layer variable modes')
        .find(entry => entry?.collectionId === collection.id) ?? null;
    };
    const before = readModes();
    if (probe && !before) fail('Probe layer does not use this variable collection', 'UNSUPPORTED_CAPABILITY');
    guard();
    try {
      mg.variables.setPageVariableMode(collection.id, matched[0].id, page.id);
      guard();
      const after = readModes();
      if (probe && after?.modeId !== matched[0].id) fail('Probe did not confirm the effective page mode', 'UNSUPPORTED_CAPABILITY');
      return { pageId: page.id, collectionId: collection.id, modeId: matched[0].id, modeName,
        verifiedBy: probe ? 'layer-mode-readback' : 'native-sync-call',
        ...(probe ? { probeLayerId: probe.id, previousModeId: before.modeId ?? null } : {}) };
    } catch (error) { unconfirmed(error, 'Page variable mode switch'); }
  }

  // Deletion is confirmed by the caller repeating the exact native name; the host cannot enumerate references.
  function deleteVariable(args, guard) {
    const page = currentPage(args.pageId);
    const variable = variableById(args.variableId);
    if (variable.name !== args.name) fail('name must exactly match the native variable name; pass the name returned by list_resources', 'CONFLICT');
    if (typeof mg.variables?.deleteVariable !== 'function') fail('Host does not expose variables.deleteVariable', 'UNSUPPORTED_CAPABILITY');
    const collectionId = variable.collectionId;
    guard();
    let result;
    try { result = mg.variables.deleteVariable(args.variableId); }
    catch (error) {
      let current;
      try { current = mg.variables.getVariableById(args.variableId); }
      catch (readError) { unconfirmed(readError, 'Variable deletion', args.variableId); }
      if (current?.id === args.variableId && current.name === args.name && current.collectionId === collectionId) throw error;
      unconfirmed(error, 'Variable deletion', args.variableId);
    }
    try {
      if (result && typeof result.then === 'function') {
        Promise.resolve(result).catch(() => {});
        fail('Unexpected asynchronous delete; verify by ID before any further write', 'UNSUPPORTED_CAPABILITY');
      }
      guard();
      const current = mg.variables.getVariableById(args.variableId);
      const receipt = { pageId: page.id, variableId: args.variableId, name: args.name, collectionId };
      if (current === null) return { ...receipt, deleted: true };
      if (current?.id !== args.variableId || current.name !== args.name || current.collectionId !== collectionId) fail('Invalid variable deletion readback', 'CONFLICT');
      return { ...receipt, deletionPending: true };
    } catch (error) {
      unconfirmed(error, 'Variable deletion', args.variableId);
    }
  }

  function hashState(value) {
    const text = JSON.stringify(value);
    let hash = 2166136261;
    for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 16777619);
    return (hash >>> 0).toString(16).padStart(8, '0');
  }

  // Session pressure is what the sandbox dies of, so it is counted instead of discovered after a crash.
  let nodeStates = 0;
  function nodeState(item, binding) {
    nodeStates++;
    const state = { id: item.id, type: item.type, removed: item.removed, name: item.name, x: item.x, y: item.y, width: item.width, height: item.height,
      parentId: item.parent?.id, fills: binding && !binding.stroke && item.id === binding.id && Number.isInteger(binding.index) && Array.isArray(item.fills)
        ? item.fills.map((fill, index) => {
          if (index !== binding.index) return fill;
          if (Number.isInteger(binding.stopIndex)) {
            // A stop bind rewrites one stop only. The paint-level reference must stay as it was, so it stays in the
            // fingerprint: a concurrent rebind of the whole paint is a real change, not churn to be masked.
            if (!Array.isArray(fill.gradientStops)) return fill;
            const { id: _paintId, ...paint } = fill;
            return { ...paint, gradientStops: fill.gradientStops.map((stop, position) => {
              if (position !== binding.stopIndex) return stop;
              const { color: _stopColor, colorStyleId: _stopReference, ...stopRest } = stop; return stopRest;
            }) };
          }
          const { id, color, colorStyleId, ...rest } = fill; return rest;
        }) : item.fills, strokes: binding && item.id === binding.id && binding.stroke && Number.isInteger(binding.index) && Array.isArray(item.strokes)
        ? item.strokes.map((paint, index) => {
          if (index !== binding.index) return paint;
          const { id, color, colorStyleId, ...rest } = paint; return rest;
        }) : item.strokes, strokeWeight: item.strokeWeight,
      opacity: item.opacity, isVisible: item.isVisible, isLocked: item.isLocked, rotation: item.rotation, effects: item.effects,
      cornerRadius: typeof item.cornerRadius === 'number' ? item.cornerRadius : null,
      characters: item.type === 'TEXT' ? item.characters : undefined, textStyles: item.type === 'TEXT' ? item.textStyles : undefined,
      textAutoResize: item.type === 'TEXT' ? item.textAutoResize : undefined,
      instanceProperties: instancePropertyState(item),
      flexMode: item.flexMode, layout: layoutState(item) };
    if (binding && item.id === binding.id) {
      for (const key of binding.ignore || []) delete state[key];
      if (state.layout) for (const key of [...(binding.padding || []), ...(binding.layoutIgnore || [])]) delete state.layout[key];
      if (binding.padding && binding.reflow) {
        if (item.mainAxisSizingMode === 'AUTO') delete state[item.flexMode === 'HORIZONTAL' ? 'width' : 'height'];
        if (item.crossAxisSizingMode === 'AUTO') delete state[item.flexMode === 'HORIZONTAL' ? 'height' : 'width'];
      }
    } else if (binding?.reflow && item.parent?.id === binding.id) {
      state.layoutPositioning = item.layoutPositioning;
      // Only the auto-layout parent owns these coordinates. Absolute children and their content stay protected.
      if (item.layoutPositioning === 'AUTO') { delete state.x; delete state.y; }
    }
    return state;
  }

  // A write only needs to notice that the node it touched, its child order or its container moved. Hashing a whole
  // subtree for that was the token machinery: one walk per node, and a single writer gained nothing from it.
  function nodeFingerprint(node, binding) {
    const children = node.children || [];
    return hashState({ state: nodeState(node, binding),
      order: children.length > SUBTREE_NODE_LIMIT ? children.length : children.map(child => child.id),
      parentLayout: node.id === localScope?.rootId ? undefined : layoutState(node.parent) });
  }

  // Containers are checked together with their auto-layout children: a structural edit or a size change moves them.
  function containerFingerprint(node, strictOrder = false) {
    const children = node.children || [];
    if (strictOrder && children.length > SUBTREE_NODE_LIMIT) fail('Affected parent exceeds the child-order budget; edit inside a smaller frame', 'LIMIT_EXCEEDED');
    return hashState({ state: nodeState(node),
      order: children.length > SUBTREE_NODE_LIMIT ? children.length : children.map(child => child.id),
      layoutChildren: node.type === 'FRAME' && ['HORIZONTAL', 'VERTICAL'].includes(node.flexMode)
        ? children.slice(0, SUBTREE_NODE_LIMIT).map(child => nodeState(child)) : undefined });
  }

  function nodeDetails(node) {
    const state = nodeState(node);
    const result = { ...summary(node), canExportPng: typeof node.exportAsync === 'function' };
    if (node.type === 'INSTANCE') {
      result.instanceProperties = { ...instancePropertyState(node),
        textSetterAvailable: typeof node.setProperties === 'function', variantSetterAvailable: typeof node.setVariantPropertyValues === 'function' };
    }
    if (['AUTO', 'ABSOLUTE'].includes(node.layoutPositioning)) result.layoutPositioning = node.layoutPositioning;
    if (node.type === 'TEXT') {
      result.text = String(node.characters).slice(0, 2000); result.textTruncated = node.characters.length > 2000;
      if (['NONE', 'HEIGHT', 'WIDTH_AND_HEIGHT'].includes(node.textAutoResize)) result.textAutoResize = node.textAutoResize;
    }
    // A whole-run projection: mixed segments keep the per-segment truth hidden rather than reporting a guess.
    const textStyles = Array.isArray(state.textStyles) ? state.textStyles.map(segment => segment?.textStyle).filter(Boolean) : [];
    const uniform = values => { const unique = [...new Set(values)]; return unique.length === 1 ? unique[0] : undefined; };
    const lineHeight = uniform(textStyles.map(style => style.lineHeightByPx));
    if (typeof lineHeight === 'number') result.lineHeight = lineHeight;
    // Without a native font size a size write can only be inferred from a screenshot.
    const fontSize = uniform(textStyles.map(style => style.fontSize));
    if (typeof fontSize === 'number') result.fontSize = fontSize;
    const fontWeight = uniform(textStyles.map(style => style.fontWeight));
    if (typeof fontWeight === 'number') result.fontWeight = fontWeight;
    const fontFamily = uniform(textStyles.map(style => style.fontName?.family));
    const letterSpacing = uniform(textStyles.map(style => style.letterSpacing?.value));
    if (typeof letterSpacing === 'number') result.letterSpacing = letterSpacing;
    if (typeof fontFamily === 'string' && fontFamily) result.fontFamily = fontFamily;
    if (Array.isArray(state.fills)) result.fills = JSON.parse(JSON.stringify(state.fills.slice(0, 8)));
    if (Array.isArray(state.strokes)) result.strokes = JSON.parse(JSON.stringify(state.strokes.slice(0, 8)));
    if (typeof state.opacity === 'number') result.opacity = state.opacity;
    if (typeof state.strokeWeight === 'number') result.strokeWeight = state.strokeWeight;
    if (typeof state.cornerRadius === 'number') result.radius = state.cornerRadius;
    if (node.type === 'FRAME') result.layoutMode = node.flexMode;
    const layout = layoutState(node);
    if (layout) result.layout = layout;
    // Native SceneNode state, projected under its documented names rather than Figma's visible/locked aliases.
    if (typeof state.isVisible === 'boolean') result.isVisible = state.isVisible;
    if (typeof state.isLocked === 'boolean') result.isLocked = state.isLocked;
    if (typeof state.rotation === 'number') result.rotation = state.rotation;
    return result;
  }
  // A long read yields to the host, so a control message (revoke, re-scope, inspect) is answered instead of timing out.
  // 256 KiB keeps ordinary business pages whole while still bounding one reply; callers may ask for less.
  const READ_YIELD_EVERY = 25, READ_MAX_BYTES = 262144;
  // A scan is cheap per node but unbounded in node count, and it once ran with no yield at all: a single scan of a
  // large page held the thread past the panel's 5 s control deadline, so the panel dropped the link and the in-flight
  // reply looked lost. Every loop that walks host nodes now yields on a fixed budget.
  const SEARCH_YIELD_EVERY = 200;
  const yieldToHost = () => new Promise(resolve => setTimeout(resolve, 0));
  function utf8Bytes(text) {
    let bytes = 0;
    for (let index = 0; index < text.length; index++) {
      const code = text.charCodeAt(index);
      bytes += code < 0x80 ? 1 : code < 0x800 ? 2 : code >= 0xd800 && code <= 0xdfff ? 2 : 3;
    }
    return bytes;
  }
  async function readTree(args, guard) {
    sessionBudget();
    const page = guard();
    if (args.pageId !== undefined) currentPage(args.pageId);
    const depth = args.depth ?? 3, maxNodes = args.maxNodes ?? 100, maxBytes = args.maxBytes ?? READ_MAX_BYTES;
    if (!Number.isInteger(depth) || !Number.isInteger(maxNodes) || !Number.isInteger(maxBytes)) fail('depth, maxNodes and maxBytes must be integers');
    const expandInstances = args.expandInstances ?? true;
    const rootId = args.nodeId ?? localScope.rootId;
    // A cursor is a chain of `<id>#<index>` frames: each frame names a parent whose child list was cut and the
    // index to continue at. Ids make a resumed walk notice that the tree changed underneath it.
    let frames = [];
    if (args.cursor !== undefined) {
      if (!/^\S{1,200}#\d{1,9}(?:>\S{1,200}#\d{1,9}){0,7}$/.test(args.cursor)) fail('cursor must be a value returned by a truncated read');
      frames = args.cursor.split('>').map(frame => {
        const cut = /^(.+)#(\d+)$/.exec(frame);
        return { id: cut[1], index: Number(cut[2]) };
      });
      // Resuming re-walks the path, so the caller must keep the depth that produced the cut.
      if (frames.length - 1 > depth) fail(`cursor needs depth ${frames.length - 1} or more`, 'INVALID_ARGUMENT');
    }
    const root = localScope.kind === 'page' && rootId === page.id ? page : mg.getNodeById(rootId);
    if (!root || root.removed) fail('Node not found', 'NODE_NOT_FOUND');
    assertScopedNode(root, page);
    // Visits drive yields only; `returned` counts how many nodes this reply actually sends.
    let visits = 0, returned = 0, rootStubBytes = 0, truncated = false, cursor, oversized = false;
    const link = (links, node, index) => links.concat(`${node.id}#${index}`);
    // `onPath` marks the nodes the cursor chain walks through; only those may be compared with a frame, because
    // ordinary siblings at the same level are new nodes.
    async function visit(node, level, links, budget, onPath) {
      guard(); assertScopedNode(node, page);
      if (++visits % READ_YIELD_EVERY === 0) await yieldToHost();
      const frame = onPath ? frames[level] : undefined;
      if (frame && frame.id !== node.id) fail('cursor does not describe this tree; read again without a cursor', 'INVALID_ARGUMENT');
      const result = nodeDetails(node), allChildren = node.children || [];
      // Instance internals are real native children and are included by default; callers switch them off to read
      // layout only, and the count stays visible so nothing disappears without a trace.
      const omit = !expandInstances && node.type === 'INSTANCE';
      const childNodes = omit ? [] : allChildren;
      result.childrenCount = allChildren.length;
      if (omit && allChildren.length) result.childrenOmitted = allChildren.length;
      if (frame && frame.index > childNodes.length) fail('cursor is past the end of this node', 'INVALID_ARGUMENT');
      if (childNodes.length && level >= depth) { result.childrenTruncated = true; truncated = true; return { result, nodes: 1, size: utf8Bytes(JSON.stringify(result)) }; }
      if (childNodes.length) result.children = [];
      // Everything this reply sends counts once against the budget, so each node is measured after its subtree
      // settled instead of being added on the way down and again by its parent.
      let used = utf8Bytes(JSON.stringify(result)), nodes = 1, index = frame ? frame.index : 0;
      if (level === 0) returned += 1;
      if (level === 0) rootStubBytes = used;
      if (frame && level < frames.length - 1) {
        // This child was already sent by the reply that cut the walk: resume inside it, then take its siblings.
        const resumed = childNodes[frame.index];
        if (!resumed) fail('cursor is past the end of this node', 'INVALID_ARGUMENT');
        const child = await visit(resumed, level + 1, link(links, result, frame.index), budget - used, true);
        if (used + child.size > budget) {
          // The caller shrank the budget below what the cut branch needs; never silently skip that branch.
          oversized = true; cursor = link(links, result, frame.index).join('>');
          result.childrenTruncated = true; truncated = true; return { result, nodes, size: used };
        }
        used += child.size; returned += child.nodes; nodes += child.nodes; result.children.push(child.result);
        if (cursor) { result.childrenTruncated = true; truncated = true; return { result, nodes, size: used }; }
        index = frame.index + 1;
      }
      for (; index < childNodes.length; index++) {
        if (returned >= maxNodes) { cursor = link(links, result, index).join('>'); result.childrenTruncated = true; truncated = true; break; }
        const childLinks = link(links, result, index);
        const child = await visit(childNodes[index], level + 1, childLinks, budget - used, false);
        if (used + child.size > budget) {
          // The subtree does not fit here. Describe it shallowly when that still fits, and always continue inside
          // it, so a continuation descends instead of repeating the same cut point until the budget is raised.
          const stub = child.nodes > 1 ? { ...child.result, childrenTruncated: true } : null;
          if (stub) delete stub.children;
          const stubSize = stub ? utf8Bytes(JSON.stringify(stub)) : child.size;
          if (stub && used + stubSize <= budget) {
            used += stubSize; returned += 1; nodes += 1; result.children.push(stub);
            // The stub is already delivered, so the continuation descends into it instead of repeating it.
            cursor = childLinks.concat(`${stub.id}#0`).join('>');
          } else {
            // Nothing of this child fits here: resume at this child, so the caller can raise the budget or
            // carry on from a reply that starts with this node.
            cursor = childLinks.join('>');
            if (stubSize + rootStubBytes > maxBytes) oversized = true;
          }
          result.childrenTruncated = true; truncated = true; break;
        }
        used += child.size; returned += child.nodes; nodes += child.nodes; result.children.push(child.result);
        if (cursor) { result.childrenTruncated = true; truncated = true; break; }
      }
      return { result, nodes, size: used };
    }
    const tree = await visit(root, 0, [], maxBytes, frames.length > 0);
    return { pageId: page.id, root: tree.result, nodesReturned: tree.nodes, bytes: tree.size, truncated, ...(cursor ? { cursor } : {}), ...(oversized ? { oversized: true } : {}) };
  }


  // Measured death of the sandbox sits near 6.4M node-state reads (a crash that needed a plugin reload), so the read
  // paths refuse to approach it. The reply names the only recovery that works instead of dying mid-command.
  const SESSION_NODE_STATE_BUDGET = 1500000;
  function sessionBudget() {
    if (nodeStates < SESSION_NODE_STATE_BUDGET) return;
    fail(`本次会话已读取 ${nodeStates} 个节点状态，已接近插件沙箱的崩溃边界；请关闭并重新打开「画布桥」插件窗口后继续。未确认的读写先用 get_command_receipt 核对，不要重放。`, 'HOST_SESSION_BUDGET');
  }
  async function searchNodes(args, guard) {
    sessionBudget();
    const page = guard();
    if (args.pageId !== undefined) currentPage(args.pageId);
    if (args.query === undefined && args.type === undefined) fail('query or type is required');
    if (args.query === '') fail('query must not be empty');
    const query = args.query;
    const match = args.match ?? 'contains';
    if (!['exact', 'contains'].includes(match)) fail('match must be exact or contains');
    if (args.match !== undefined && query === undefined) fail('match requires query');
    const maxScan = args.maxScan ?? 5000, maxResults = args.maxResults ?? 50;
    if (!Number.isInteger(maxScan) || !Number.isInteger(maxResults)) fail('maxScan and maxResults must be integers');
    const rootId = args.nodeId ?? localScope.rootId;
    const root = localScope.kind === 'page' && rootId === page.id ? page : mg.getNodeById(rootId);
    assertScopedNode(root, page);
    const maxPath = 32, basePath = [];
    let basePathTruncated = false;
    for (let ancestor = root.parent; ancestor; ancestor = ancestor.parent) {
      if (!insideScope(ancestor, page)) break;
      if (basePath.length === maxPath) { basePathTruncated = true; break; }
      basePath.push({ id: ancestor.id, name: String(ancestor.name ?? ''), type: String(ancestor.type ?? '') });
      if (ancestor.id === localScope.rootId) break;
    }
    basePath.reverse();
    const stack = [{ node: root, entered: false, childIndex: 0 }];
    const results = [];
    let scanned = 0, resultsTruncated = false, pathTruncated = false;
    const nameMatches = name => query === undefined || (match === 'exact' ? name === query : name.toLocaleLowerCase().includes(query.toLocaleLowerCase()));
    let ticks = 0;
    while (stack.length && scanned < maxScan) {
      guard();
      if (++ticks % SEARCH_YIELD_EVERY === 0) await yieldToHost();
      const frame = stack[stack.length - 1];
      if (!frame.entered) {
        assertScopedNode(frame.node, page);
        frame.entered = true; scanned++;
        const name = String(frame.node.name ?? ''), type = String(frame.node.type ?? '');
        if (nameMatches(name) && (args.type === undefined || type === args.type)) {
          if (results.length < maxResults) {
            const stackParentCount = stack.length - 1;
            const baseCount = Math.max(0, maxPath - stackParentCount);
            const parentPath = basePath.slice(Math.max(0, basePath.length - baseCount));
            for (let index = Math.max(0, stackParentCount - maxPath); index < stackParentCount; index++) {
              const node = stack[index].node;
              parentPath.push({ id: node.id, name: String(node.name ?? ''), type: String(node.type ?? '') });
            }
            const parentPathTruncated = basePathTruncated || basePath.length + stackParentCount > maxPath;
            pathTruncated ||= parentPathTruncated;
            results.push({ id: frame.node.id, name, type, parentPath,
              ...(parentPathTruncated ? { parentPathTruncated: true } : {}) });
          } else resultsTruncated = true;
        }
      }
      const children = frame.node.children || [];
      if (frame.childIndex < children.length) stack.push({ node: children[frame.childIndex++], entered: false, childIndex: 0 });
      else stack.pop();
    }
    const scanTruncated = stack.some(frame => !frame.entered || frame.childIndex < (frame.node.children || []).length);
    return { pageId: page.id, rootId: root.id, scanned, results, scanTruncated, resultsTruncated, pathTruncated,
      truncated: scanTruncated || resultsTruncated || pathTruncated };
  }
  function locateNode(args, guard) {
    const page = guard();
    if (typeof mg.viewport?.scrollAndZoomIntoView !== 'function') fail('Host does not support viewport locating', 'UNSUPPORTED_CAPABILITY');
    currentPage(args.pageId);
    const node = mg.getNodeById(args.nodeId);
    assertScopedNode(node, page);
    mg.viewport.scrollAndZoomIntoView([node]);
    guard(); assertScopedNode(node, page);
    return { pageId: page.id, id: node.id, located: true };
  }

  // The sandbox heap is small and fixed: a PNG never becomes a JS array (16 bytes per byte in QuickJS) and never
  // becomes one multi-megabyte string. It leaves as base64 chunks that the UI reassembles before forwarding.
  const BASE64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  // A multiple of 3, so every chunk but the last encodes without padding and the chunks concatenate cleanly.
  const SCREENSHOT_CHUNK_BYTES = 32766;
  function base64Slice(bytes, start, end) {
    const parts = [];
    let line = '';
    for (let index = start; index < end; index += 3) {
      const a = bytes[index], b = index + 1 < end ? bytes[index + 1] : 0, c = index + 2 < end ? bytes[index + 2] : 0;
      line += BASE64_ALPHABET[a >> 2] + BASE64_ALPHABET[((a & 3) << 4) | (b >> 4)] +
        (index + 1 < end ? BASE64_ALPHABET[((b & 15) << 2) | (c >> 6)] : '=') +
        (index + 2 < end ? BASE64_ALPHABET[c & 63] : '=');
      if (line.length >= 1024) { parts.push(line); line = ''; }
    }
    if (line) parts.push(line);
    return parts.join('');
  }
  async function screenshot(args, guard, commandId) {
    const page = guard();
    if (args.pageId !== undefined) currentPage(args.pageId);
    const node = args.nodeId ? mg.getNodeById(args.nodeId) : localScope.kind === 'page' ? page : mg.getNodeById(localScope.rootId);
    assertScopedNode(node, page);
    if (typeof node.exportAsync !== 'function') fail('This node cannot export PNG; use an authorized nodeId with canExportPng=true from get_node_tree', 'UNSUPPORTED_CAPABILITY');
    if (!Number.isFinite(node.width * node.height) || node.width * node.height > 8e6) fail('Screenshot exceeds 8 million pixels; select a smaller frame', 'LIMIT_EXCEEDED');
    const bytes = await node.exportAsync({ format: 'PNG' });
    guard(); assertScopedNode(node, page);
    if (!bytes || !(bytes instanceof Uint8Array) || bytes.length > 2 * 1024 * 1024 || bytes.length < 24) fail('PNG export is empty, unsupported or exceeds 2 MiB', 'LIMIT_EXCEEDED');
    if (commandId === undefined) fail('Screenshot requires a command id', 'INVALID_ARGUMENT');
    const chunkCount = Math.max(1, Math.ceil(bytes.length / SCREENSHOT_CHUNK_BYTES));
    for (let seq = 0; seq < chunkCount; seq++) {
      const start = seq * SCREENSHOT_CHUNK_BYTES;
      post({ kind: 'image_chunk', id: commandId, seq, total: chunkCount,
        data: base64Slice(bytes, start, Math.min(start + SCREENSHOT_CHUNK_BYTES, bytes.length)) });
      // A long export must not starve the host message pump: a closed scope still has to reach this command.
      if (seq % 8 === 7) { guard(); await yieldToHost(); }
    }
    guard();
    return { pageId: page.id, nodeId: node.id, mimeType: 'image/png', chunkCount, byteLength: bytes.length, width: node.width, height: node.height };
  }
  let channel = null;
  const post = (message) => mg.ui.postMessage({ ...message, ...(channel ? { channel } : {}) });
  if (hasPageEvents) {
    mg.on('currentpagechange', () => { clearScope(); post({ kind: 'page_changed', pageId: mg.document.currentPage?.id ?? null }); });
    mg.on('selectionchange', () => post({ kind: 'selection_changed' }));
  }
  // Receipts make "did that write land?" answerable after a lost reply; they never re-execute anything.
  const RECEIPT_KEY = 'canvas-bridge-receipts', RECEIPT_LIMIT = 50, RECEIPT_RESULT_BYTES = 8000, RECEIPT_TOTAL_BYTES = 65536;
  let receipts = null;
  async function storedReceipts() {
    if (receipts) return receipts;
    try {
      const raw = mg.clientStorage ? await mg.clientStorage.getAsync(RECEIPT_KEY) : null;
      receipts = Array.isArray(raw) ? raw.filter(entry => entry && typeof entry.commandId === 'string').slice(-RECEIPT_LIMIT) : [];
    } catch { receipts = []; }
    return receipts;
  }
  async function saveReceipt(entry) {
    const list = await storedReceipts();
    let result = entry.result, bytes;
    // Reads report their own size. Stringifying a 256 KB tree again just to measure it would double the sandbox peak
    // for every deep read, which is the kind of allocation this fixed heap cannot absorb.
    if (result && typeof result === 'object' && Number.isFinite(result.bytes)) bytes = result.bytes;
    else { try { bytes = (JSON.stringify(result) ?? '').length; } catch { bytes = Infinity; } }
    // A receipt is a lookup record, not a copy of the canvas: huge readbacks stay out of storage.
    if (bytes > RECEIPT_RESULT_BYTES) result = { truncated: true, bytes };
    const next = list.filter(item => item.commandId !== entry.commandId).concat({ ...entry, result, resultBytes: bytes }).slice(-RECEIPT_LIMIT);
    // Retained receipts are bounded by total size as well as count, so they never grow into a second canvas copy.
    let total = 0;
    for (let index = next.length - 1; index >= 0; index--) {
      const size = Number(next[index].resultBytes);
      total += Number.isFinite(size) ? size : RECEIPT_TOTAL_BYTES;
      if (total > RECEIPT_TOTAL_BYTES) { next.splice(0, index + 1); break; }
    }
    receipts = next;
    try { if (mg.clientStorage) await mg.clientStorage.setAsync(RECEIPT_KEY, next); } catch { /* the in-memory copy still answers this session */ }
  }
  function receiptCommand(message) {
    const args = message.args === undefined ? {} : message.args;
    string(args.commandId, 'commandId', 200);
    return args.commandId;
  }
  // <generated:tool-contract>
  // Generated from server.mjs `tools`. Do not edit by hand.
  const TOOL_CONTRACT = {
    "service_status": {"args":[],"params":{}},
    "list_canvases": {"args":[],"params":{}},
    "approve_connection": {"args":["installationId","requestId"],"params":{"installationId":{"type":"string","minLength":1,"maxLength":200},"requestId":{"type":"string","minLength":1,"maxLength":200}}},
    "use_canvas": {"args":["canvasId"],"params":{"canvasId":{"type":"string","minLength":1,"maxLength":200}}},
    "canvas_context": {"args":[],"params":{}},
    "get_command_receipt": {"args":["commandId"],"params":{"commandId":{"type":"string","minLength":1,"maxLength":200}}},
    "search_nodes": {"args":["match","maxResults","maxScan","nodeId","pageId","query","type"],"params":{"match":{"type":"string","enum":["exact","contains"]},"maxResults":{"type":"integer","minimum":1,"maximum":100},"maxScan":{"type":"integer","minimum":1,"maximum":10000},"nodeId":{"type":"string","minLength":1,"maxLength":200},"pageId":{"type":"string","minLength":1,"maxLength":200},"query":{"type":"string","minLength":1,"maxLength":200},"type":{"type":"string","minLength":1,"maxLength":200}}},
    "get_node_tree": {"args":["cursor","depth","expandInstances","maxBytes","maxNodes","nodeId","pageId"],"params":{"cursor":{"type":"string","minLength":3,"maxLength":512},"depth":{"type":"integer","minimum":0,"maximum":8},"expandInstances":{"type":"boolean"},"maxBytes":{"type":"integer","minimum":4096,"maximum":1048576},"maxNodes":{"type":"integer","minimum":1,"maximum":500},"nodeId":{"type":"string","minLength":1,"maxLength":200},"pageId":{"type":"string","minLength":1,"maxLength":200}}},
    "get_screenshot": {"args":["nodeId","pageId"],"params":{"nodeId":{"type":"string","minLength":1,"maxLength":200},"pageId":{"type":"string","minLength":1,"maxLength":200}}},
    "locate_node": {"args":["nodeId","pageId"],"params":{"nodeId":{"type":"string","minLength":1,"maxLength":200},"pageId":{"type":"string","minLength":1,"maxLength":200}}},
    "create_design": {"args":["nodes","pageId","parentId"],"params":{"nodes":{"type":"array","minItems":1,"maxItems":100},"pageId":{"type":"string","minLength":1,"maxLength":200},"parentId":{"type":"string","minLength":1,"maxLength":200}}},
    "sync_tree": {"args":["expectedChildIds","nodes","pageId","parentId"],"params":{"expectedChildIds":{"type":"array","maxItems":1000},"nodes":{"type":"array","minItems":1,"maxItems":100},"pageId":{"type":"string","minLength":1,"maxLength":200},"parentId":{"type":"string","minLength":1,"maxLength":200}}},
    "update_node": {"args":["id","pageId","patch"],"params":{"id":{"type":"string","minLength":1,"maxLength":200},"pageId":{"type":"string","minLength":1,"maxLength":200},"patch":{"type":"object"}}},
    "update_nodes": {"args":["nodes","pageId","patch"],"params":{"nodes":{"type":"array","minItems":1,"maxItems":20},"pageId":{"type":"string","minLength":1,"maxLength":200},"patch":{"type":"object"}}},
    "edit_structure": {"args":["id","index","operation","pageId","parentId"],"params":{"id":{"type":"string","minLength":1,"maxLength":200},"index":{"type":"integer","minimum":0,"maximum":2147483647},"operation":{"type":"string","enum":["move","duplicate","delete"]},"pageId":{"type":"string","minLength":1,"maxLength":200},"parentId":{"type":"string","minLength":1,"maxLength":200}}},
    "list_resources": {"args":["componentUkey","kind","limit","offset","query","variableId"],"params":{"componentUkey":{"type":"string","minLength":1,"maxLength":200},"kind":{"type":"string","enum":["component","color","number","team-color","team-number","team-string","team-boolean","team-style"]},"limit":{"type":"integer","minimum":1,"maximum":100},"offset":{"type":"integer","minimum":0,"maximum":10000},"query":{"type":"string","minLength":1,"maxLength":200},"variableId":{"type":"string","minLength":1,"maxLength":200}}},
    "create_component_instance": {"args":["componentUkey","pageId","parentId"],"params":{"componentUkey":{"type":"string","minLength":1,"maxLength":200},"pageId":{"type":"string","minLength":1,"maxLength":200},"parentId":{"type":"string","minLength":1,"maxLength":200}}},
    "ensure_color_variable": {"args":["collectionName","color","modes","name","pageId"],"params":{"collectionName":{"type":"string","minLength":1,"maxLength":200},"color":{"type":"string","pattern":"^#[0-9A-Fa-f]{6}$"},"modes":{"type":"array","minItems":1,"maxItems":10},"name":{"type":"string","minLength":1,"maxLength":200},"pageId":{"type":"string","minLength":1,"maxLength":200}}},
    "bind_color_variable": {"args":["gradientStopIndex","id","index","pageId","target","variableId"],"params":{"gradientStopIndex":{"type":"integer","minimum":0,"maximum":2147483647},"id":{"type":"string","minLength":1,"maxLength":200},"index":{"type":"integer","minimum":0,"maximum":2147483647},"pageId":{"type":"string","minLength":1,"maxLength":200},"target":{"type":"string","enum":["fill","stroke"]},"variableId":{"type":"string","minLength":1,"maxLength":200}}},
    "ensure_number_variable": {"args":["collectionName","modes","name","pageId","value"],"params":{"collectionName":{"type":"string","minLength":1,"maxLength":200},"modes":{"type":"array","minItems":1,"maxItems":10},"name":{"type":"string","minLength":1,"maxLength":200},"pageId":{"type":"string","minLength":1,"maxLength":200},"value":{"type":"number"}}},
    "bind_number_variable": {"args":["effectIndex","id","pageId","target","variableId"],"params":{"effectIndex":{"type":"integer","minimum":0,"maximum":2147483647},"id":{"type":"string","minLength":1,"maxLength":200},"pageId":{"type":"string","minLength":1,"maxLength":200},"target":{"type":"string","enum":["padding:all","padding:topBottom","padding:leftRight","padding:top","padding:right","padding:bottom","padding:left","radius:all","radius:topLeft","radius:topRight","radius:bottomRight","radius:bottomLeft","dimension:width","dimension:height","dimension:maxWidth","dimension:maxHeight","dimension:minWidth","dimension:minHeight","opacity","stroke:all","stroke:top","stroke:right","stroke:bottom","stroke:left","effect:x","effect:y","effect:blur","effect:spread","fontSize","lineHeight","letterSpacing","paragraphSpacing","fontWeight"]},"variableId":{"type":"string","minLength":1,"maxLength":200}}},
    "bind_boolean_variable": {"args":["id","pageId","target","variableId"],"params":{"id":{"type":"string","minLength":1,"maxLength":200},"pageId":{"type":"string","minLength":1,"maxLength":200},"target":{"type":"string","enum":["visible"]},"variableId":{"type":"string","minLength":1,"maxLength":200}}},
    "bind_string_variable": {"args":["id","pageId","target","variableId"],"params":{"id":{"type":"string","minLength":1,"maxLength":200},"pageId":{"type":"string","minLength":1,"maxLength":200},"target":{"type":"string","enum":["textContent"]},"variableId":{"type":"string","minLength":1,"maxLength":200}}},
    "unlink_variable_reference": {"args":["gradientStopIndex","id","index","pageId","target"],"params":{"gradientStopIndex":{"type":"integer","minimum":0,"maximum":2147483647},"id":{"type":"string","minLength":1,"maxLength":200},"index":{"type":"integer","minimum":0,"maximum":2147483647},"pageId":{"type":"string","minLength":1,"maxLength":200},"target":{"type":"string","enum":["fill:color","stroke:color","textContent"]}}},
    "apply_team_style": {"args":["id","pageId","target","ukey"],"params":{"id":{"type":"string","minLength":1,"maxLength":200},"pageId":{"type":"string","minLength":1,"maxLength":200},"target":{"type":"string","enum":["fill","stroke"]},"ukey":{"type":"string","minLength":1,"maxLength":200}}},
    "set_variable_mode": {"args":["collectionName","modeName","pageId","probeLayerId"],"params":{"collectionName":{"type":"string","minLength":1,"maxLength":200},"modeName":{"type":"string","minLength":1,"maxLength":200},"pageId":{"type":"string","minLength":1,"maxLength":200},"probeLayerId":{"type":"string","minLength":1,"maxLength":200}}},
    "delete_variable": {"args":["name","pageId","variableId"],"params":{"name":{"type":"string","minLength":1,"maxLength":200},"pageId":{"type":"string","minLength":1,"maxLength":200},"variableId":{"type":"string","minLength":1,"maxLength":200}}},
  };
  // </generated:tool-contract>
  // One gate for every tool, driven by the contract above: names, types, ranges, enums and patterns are declared once
  // in server.mjs and derived here. Relations that are not per-field (a cursor needs the depth that produced it,
  // match needs query, layout conflicts) stay in the handlers where they belong.
  function validateArgs(tool, args) {
    const contract = TOOL_CONTRACT[tool];
    if (!contract) fail(`unknown tool ${tool}`, 'INVALID_ARGUMENT');
    keys(args, contract.args, 'args');
    for (const [label, rule] of Object.entries(contract.params)) {
      const value = args[label];
      if (value === undefined) continue;
      if (rule.type === 'string') {
        if (typeof value !== 'string') fail(`${label} must be a string`);
        if (rule.minLength && value.trim().length < 1 && rule.minLength >= 1) fail(`${label} must be a nonempty string of at most ${rule.maxLength ?? 200} characters`);
        if (rule.minLength > 1 && value.length < rule.minLength) fail(`${label} must be at least ${rule.minLength} characters`);
        if (rule.maxLength !== undefined && value.length > rule.maxLength) fail(`${label} must be a nonempty string of at most ${rule.maxLength} characters`);
        if (rule.enum && !rule.enum.includes(value)) fail(`${label} must be one of ${rule.enum.join(', ')}`);
        if (rule.pattern && !new RegExp(rule.pattern).test(value)) fail(`${label} must match ${rule.pattern}`);
      } else if (rule.type === 'integer' || rule.type === 'number') {
        const integer = rule.type === 'integer';
        if (typeof value !== 'number' || !Number.isFinite(value) || (integer && !Number.isInteger(value))) {
          fail(`${label} must be a${integer ? 'n integer' : ' finite number'}${boundsOf(rule)}`);
        }
        if ((rule.minimum !== undefined && value < rule.minimum) || (rule.maximum !== undefined && value > rule.maximum)) {
          fail(`${label} must be a${integer ? 'n integer' : ' finite number'}${boundsOf(rule)}`);
        }
      } else if (rule.type === 'boolean') {
        if (typeof value !== 'boolean') fail(`${label} must be a boolean`);
      } else if (rule.type === 'object') {
        object(value, label);
      } else if (rule.type === 'array') {
        if (!Array.isArray(value)) fail(`${label} must be an array`);
        if (rule.minItems !== undefined && value.length < rule.minItems) fail(`${label} must contain at least ${rule.minItems} items`);
        if (rule.maxItems !== undefined && value.length > rule.maxItems) fail(`${label} must contain at most ${rule.maxItems} items`);
      }
    }
    return args;
  }
  const boundsOf = rule => rule.minimum === undefined && rule.maximum === undefined ? ''
    : ` in [${rule.minimum ?? '-Infinity'}, ${rule.maximum ?? 'Infinity'}]`;
  async function dispatch(message) {
    keys(message, ['kind', 'id', 'tool', 'args', 'scope', 'activationId', 'channel'], 'command');
    if (message.kind !== 'command') fail('kind must be command');
    // The argument surface is declared once in server.mjs and enforced here for every tool, before any host access.
    message.args = message.args ?? {};
    validateArgs(message.tool, message.args);
    if (!(typeof message.id === 'string' && message.id.length > 0 && message.id.length <= 200) &&
        !(typeof message.id === 'number' && Number.isSafeInteger(message.id))) fail('id must be a nonempty string or safe integer');
    if (!channel || message.channel !== channel) fail('Invalid message channel');
    if (WRITE_TOOLS.includes(message.tool)) {
      const key = JSON.stringify(message.id);
      if (consumedWrites.has(key)) fail('Write command already consumed; inspect the tree, never replay it', 'DUPLICATE_COMMAND');
      if (consumedWrites.size >= 10000) fail('Write command limit reached; reopen the plugin', 'LIMIT_EXCEEDED');
      consumedWrites.add(key);
    }
    const guard = commandGuard(message);
    if (message.tool === 'locate_node') return locateNode(message.args, guard);
    const page = guard();
    if (message.tool === 'canvas_context') {
      keys(message.args, [], 'args');
      return { documentId: documentId(), pageId: page.id, pageName: page.name, scope: { ...localScope },
        selection: page.selection.filter(node => insideScope(node, page)).slice(0, 100).map(node => nodeDetails(node)) };
    }
    if (message.tool === 'search_nodes') return searchNodes(message.args, guard);
    if (message.tool === 'get_node_tree') return readTree(message.args, guard);
    if (message.tool === 'get_screenshot') return screenshot(message.args, guard, message.id);
    if (message.tool === 'create_design') return createDesign(message.args, guard);
    if (message.tool === 'sync_tree') return syncTree(message.args, guard);
    if (message.tool === 'update_node') return updateNode(message.args, guard);
    if (message.tool === 'edit_structure') return editStructure(message.args, guard);
    if (message.tool === 'update_nodes') return updateNodes(message.args, guard);
    if (message.tool === 'list_resources') return listResources(message.args, guard);
    if (message.tool === 'create_component_instance') return createComponentInstance(message.args, guard);
    if (message.tool === 'bind_color_variable') return bindColorVariable(message.args, guard);
    if (message.tool === 'bind_number_variable') return bindNumberVariable(message.args, guard);
    if (message.tool === 'bind_boolean_variable') return bindBooleanVariable(message.args, guard);
    if (message.tool === 'bind_string_variable') return bindStringVariable(message.args, guard);
    if (message.tool === 'unlink_variable_reference') return unlinkVariableReference(message.args, guard);
    if (message.tool === 'apply_team_style') return applyTeamStyle(message.args, guard);
    if (message.tool === 'ensure_color_variable') return ensureColorVariable(message.args, guard);
    if (message.tool === 'ensure_number_variable') return ensureNumberVariable(message.args, guard);
    if (message.tool === 'set_variable_mode') return setVariableMode(message.args, guard);
    if (message.tool === 'delete_variable') return deleteVariable(message.args, guard);
    fail(`unsupported tool: ${String(message.tool)}`);
  }
  async function control(message) {
    const { id, action, args = {} } = message;
    try {
      if (typeof message.channel !== 'string' || !/^[a-f0-9]{32}$/.test(message.channel)) fail('Invalid control channel');
      if (message.action === 'initialize' && args.protocol !== PROTOCOL) fail('插件 UI 与主线程协议不一致；请重新加载插件的 manifest.json。', 'VERSION_MISMATCH');
      if (message.action === 'initialize') { clearScope(); channel = message.channel; }
      if (channel && message.channel !== channel) fail('Control channel already established');
      if (!channel && action !== 'inspect') fail('Initialize the host first');
      channel = message.channel;
      let value;
      if (action === 'initialize') {
        value = { ready: true, protocol: PROTOCOL, bridgeVersion: BRIDGE_VERSION };
      } else if (action === 'inspect') {
        const page = mg.document.currentPage;
        // Exportability is checked per node; an empty page can gain exportable layers after activation.
        value = { fileName: mg.document.name || '文件 ' + documentId(), documentId: documentId(), pageId: page.id, pageName: page.name,
          selection: page.selection.slice(0, 100).map(summary), pageListenerAvailable: hasPageEvents,
          capabilities: { nodeTree: true, nodeSearch: true, screenshot: true, viewportLocate: typeof mg.viewport?.scrollAndZoomIntoView === 'function' },
          session: { nodeStates, nodeStateBudget: SESSION_NODE_STATE_BUDGET } };
      } else if (action === 'setScope') {
        if (!hasPageEvents) fail('Page-change events unavailable; authorization disabled', 'UNSUPPORTED_CAPABILITY');
        const page = mg.document.currentPage;
        if (args.documentId !== undefined && args.documentId !== documentId()) fail('Authorized file changed', 'SCOPE_CHANGED');
        if (!documentId()) fail('Host does not expose a stable document identity', 'UNSUPPORTED_CAPABILITY');
        if (!page || page.id !== args.pageId) fail('Select a target on the current page', 'SCOPE_CHANGED');
        if (typeof args.readOnly !== 'boolean' || typeof args.allowScreenshot !== 'boolean') fail('Invalid scope permissions');
        if (own(args, 'allowResources') && typeof args.allowResources !== 'boolean') fail('allowResources must be boolean');
        if (own(args, 'allowVariableCreation') && typeof args.allowVariableCreation !== 'boolean') fail('allowVariableCreation must be boolean');
        if (own(args, 'allowVariableDeletion') && typeof args.allowVariableDeletion !== 'boolean') fail('allowVariableDeletion must be boolean');
        if (args.kind === 'frame') {
          const node = mg.getNodeById(args.rootId);
          if (!node || node.removed || node.type !== 'FRAME' || !onPage(node, page)) fail('Select one frame on the current page');
        } else if (args.kind !== 'page' || args.rootId !== page.id) fail('Invalid page scope');
        clearScope();
        const granted = key => own(args, key) && args[key] === true;
        localScope = { documentId: documentId(), pageId: page.id, kind: args.kind, rootId: args.rootId, readOnly: args.readOnly, allowScreenshot: args.allowScreenshot, allowResources: granted('allowResources'), allowVariableCreation: granted('allowVariableCreation'),
          allowVariableDeletion: granted('allowVariableDeletion') && args.kind === 'page' && !args.readOnly && granted('allowResources') };
        value = { ...localScope };
      } else if (action === 'bindActivation') {
        string(args.activationId, 'activationId', 200);
        if (!localScope) fail('No prepared scope'); activationId = args.activationId; value = true;
      } else if (action === 'clearScope') { clearScope(); value = true; }
      else if (action === 'getTrust') { if (!mg.clientStorage) fail('Persistent storage unavailable'); value = await mg.clientStorage.getAsync('canvas-bridge-trust') ?? null; }
      else if (action === 'clearTrust') {
        if (localScope) fail('Disable MCP before resetting trust');
        if (!mg.clientStorage) fail('Persistent storage unavailable');
        await mg.clientStorage.setAsync('canvas-bridge-trust', null); value = true;
      }
      else if (action === 'saveTrust') {
        if (!mg.clientStorage) fail('Persistent storage unavailable'); object(args.trust, 'trust');
        if (!/^[a-f0-9]{32,64}$/.test(args.trust.installationId) || typeof args.trust.serverId !== 'string' || !/^[a-f0-9]{64}$/.test(args.trust.credential)) fail('Invalid trust credential');
        await mg.clientStorage.setAsync('canvas-bridge-trust', args.trust); value = true;
      } else fail('Unsupported control action');
      post({ kind: 'control_result', id, ok: true, value });
    } catch (error) { post({ kind: 'control_result', id, ok: false, error: errorText(error), code: error.code }); }
  }
  let queue = Promise.resolve();
  let queued = 0, queueEpoch;
  mg.ui.onmessage = (message) => {
    if (message?.kind === 'control') return control(message);
    // A receipt lookup reads the local store only, so it must not queue behind a long canvas command.
    if (message?.kind === 'command' && message.channel === channel && message.tool === 'get_command_receipt') {
      (async () => {
        try {
          const commandId = receiptCommand(message);
          const found = (await storedReceipts()).find(item => item.commandId === commandId);
          post({ kind: 'result', id: message.id, ok: true, value: found ? { found: true, commandId, receipt: found } : { found: false, commandId, status: 'unknown' } });
        } catch (error) {
          post({ kind: 'result', id: message.id, ok: false, code: error.code || 'EXECUTION_FAILED', error: errorText(error).slice(0, 500), resultConfirmed: true, safeToRetry: true });
        }
      })();
      return;
    }
    // 重连可以先完成；旧范围的任务未结束时，不把新命令排在它后面。
    if (queued && queueEpoch !== scopeEpoch && message?.kind === 'command' && message.channel === channel) {
      post({ kind: 'result', id: message.id, ok: false, code: 'BUSY', error: '上一连接的宿主任务尚未结束，本次请求未执行' });
      return;
    }
    const run = async () => {
      const id = message && own(message, 'id') ? message.id : null;
      // Exactly one reply per command, and no bookkeeping may block it. Under heap pressure a clientStorage write
      // throws, and an exception escaping this body used to leave the caller waiting out the whole command deadline.
      let replied = false;
      const reply = (payload) => { if (replied) return; replied = true; try { post(payload); } catch { /* the caller times out */ } };
      const receipt = async (entry) => {
        try { await saveReceipt({ commandId: String(id), tool: message?.tool, at: Date.now(), ...entry }); } catch { /* best effort */ }
      };
      try {
        const value = await dispatch(message);
        reply({ kind: 'result', id, ok: true, value });
        await receipt({ status: 'completed', result: value });
      } catch (thrown) {
        // The sandbox heap reports overflow as a catchable InternalError (measured: roughly 90-100 MiB of live heap).
        // Turning it into a normal failure keeps the runtime alive, and a write that may have half-applied stays
        // unconfirmed instead of looking like a command that silently vanished.
        const overflow = thrown && /InternalError|RangeError/.test(String(thrown.name)) && /out of memory|allocation size/i.test(String(thrown.message));
        const write = WRITE_TOOLS.includes(message?.tool);
        const error = overflow
          ? Object.assign(Error('插件沙箱堆内存不足，本条命令未完成；请缩小读取范围或截图尺寸后重试。'),
            { code: 'OUT_OF_MEMORY', causeCode: 'SANDBOX_OUT_OF_MEMORY', resultConfirmed: !write, safeToRetry: !write })
          : thrown;
        const fieldPath = error.code === 'INVALID_ARGUMENT' && typeof error.fieldPath === 'string' && /^[A-Za-z][A-Za-z0-9_.[\]]{0,159}$/.test(error.fieldPath) ? error.fieldPath : undefined;
        const suggestion = fieldPath && error.suggestion === 'flexMode' ? 'flexMode' : undefined;
        reply({ kind: 'result', id, ok: false,
          error: fieldPath ? `${fieldPath} is unsupported${suggestion ? `; use ${suggestion}` : ''}` : errorText(error).slice(0, 500),
          code: error.code || 'EXECUTION_FAILED',
          hint: error.hint,
          ...(fieldPath ? { fieldPath, ...(suggestion ? { suggestion, hint: 'Field names are case-sensitive; use the documented property.' } : {}) } : {}),
          resultConfirmed: error.resultConfirmed, safeToRetry: error.safeToRetry,
          causeCode: error.causeCode, partialSideEffects: error.partialSideEffects });
        await receipt({ status: error.resultConfirmed === false ? 'unconfirmed' : 'failed',
          result: { code: error.code || 'EXECUTION_FAILED', error: errorText(error).slice(0, 500), resultConfirmed: error.resultConfirmed,
            safeToRetry: error.safeToRetry, causeCode: error.causeCode, partialSideEffects: error.partialSideEffects } });
      }
    };
    if (!queued) queueEpoch = scopeEpoch;
    queued++;
    // `run` never rejects, so one failing command cannot stall the queue behind it.
    queue = queue.then(run, run).finally(() => { queued--; }); return queue;
  };
  mg.showUI(__html__, { width: 320, height: 380 });
})();

