/**
 * 组件配置桥 / component configuration bridge.
 *
 * 为什么需要它：宿主设置页对 bundle 行是否自动生成配置表单，取决于其
 * describe() 内部条件（fiber.runtime.Config、ACTIVE 态、mirror 暴露等），
 * 这些条件在真实宿主里难以离线验证——v0.9.x 用户看到"配置项没了"正是
 * 这条链路不可靠。本模块把配置读写收进插件自己的桥接路由：
 * 字段元数据直接取自各行的 Config schema（schemastery 实例的 dict/meta），
 * 当前值从 entry.fiber.effectiveConfig 读（volatile 字段是 {get()} 对象，
 * 普通值是裸值），写入走官方持久化通道 configEditor.edit(entry, fn)
 * （configuration.md 语义：普通字段就地生效，不重启插件）。
 * Why this exists: the host's auto-generated settings form for bundle rows
 * depends on describe() internals we cannot verify offline, and users lost
 * the fields twice. So the plugin serves its own config read/write over the
 * local bridge: field metadata comes straight from each row's Config
 * schema, current values from the live fiber's effectiveConfig, and writes
 * go through the documented configEditor.edit() persistence path.
 *
 * 本文件不 import 任何宿主包——node --test 可独立运行。
 * No host imports; runs standalone under node --test.
 */

/** volatile 字段两态读取（{get()} 对象或裸值）/ read a possibly-volatile field. */
export function fieldVal(f, def) {
  if (f !== null && typeof f === "object" && typeof f.get === "function") {
    const v = f.get();
    return v === undefined ? def : v;
  }
  return f === undefined || f === null ? def : f;
}

/**
 * 从 schemastery object schema 提取可编辑字段元数据。
 * Extract editable field specs from a schemastery object schema.
 * @param {any} schema Config z 实例 / the Config schema instance
 * @returns {Array<{key:string,type:string,default:unknown,description:string,min?:number,step?:number}>}
 */
export function fieldSpecs(schema) {
  const dict = schema?.dict ?? {};
  return Object.entries(dict).map(([key, node]) => {
    const meta = node?.meta ?? {};
    const spec = {
      key,
      type: node?.type ?? "string",
      default: meta.default,
      description: typeof meta.description === "string" ? meta.description : "",
    };
    if (typeof meta.min === "number") spec.min = meta.min;
    if (typeof meta.step === "number") spec.step = meta.step;
    return spec;
  });
}

/**
 * 值校验/归一（按字段规格）。抛错即文案。
 * Validate + coerce one value against its field spec; throws with a
 * user-facing bilingual message on failure.
 * @param {{key:string,type:string,min?:number}} spec
 * @param {unknown} raw
 * @returns {string|number|boolean}
 */
export function coerceValue(spec, raw) {
  if (spec.type === "boolean") {
    if (raw === true || raw === false) return raw;
    if (raw === "true" || raw === "1" || raw === 1) return true;
    if (raw === "false" || raw === "0" || raw === 0) return false;
    throw new Error(`${spec.key}: 需要布尔值 / expects true/false`);
  }
  if (spec.type === "number" || spec.type === "integer" || spec.type === "natural") {
    const n = typeof raw === "number" ? raw : Number(String(raw).trim());
    if (!Number.isFinite(n)) throw new Error(`${spec.key}: 需要数字 / expects a number`);
    if (spec.step === 1 || spec.type === "integer" || spec.type === "natural") {
      if (!Number.isInteger(n)) throw new Error(`${spec.key}: 需要整数 / expects an integer`);
    }
    if (typeof spec.min === "number" && n < spec.min) {
      throw new Error(`${spec.key}: 不能小于 ${spec.min} / must be >= ${spec.min}`);
    }
    return n;
  }
  // string（含 url/路径）：非空字符串或空串（空串=清除自定义回落默认由调用方走 null）
  // string-ish: must be a string; blank allowed only for fields whose default is blank.
  if (typeof raw !== "string") throw new Error(`${spec.key}: 需要字符串 / expects a string`);
  const v = raw.trim();
  if (v === "" && !(typeof spec.default === "string" && spec.default === "")) {
    throw new Error(`${spec.key}: 不能为空 / must not be empty`);
  }
  return v;
}

/**
 * 找到某行在 configEditor 里的配置层（entry + inherited + override）。
 * Locate one row's config layer (host configuration() shape:
 * [{entry, inherited, override}]; entry.options.id is the profile row id).
 * @param {any} editor configEditor 服务 / host configEditor
 * @param {string} rowId
 */
export function findLayer(editor, rowId) {
  const list = typeof editor?.configuration === "function" ? editor.configuration() : [];
  for (const layer of list ?? []) {
    const entry = layer?.entry;
    if (entry && (entry.options?.id === rowId || entry.id === rowId)) return layer;
  }
  return undefined;
}

/** 兼容旧调用点：只要 entry。/ Legacy helper: entry only. */
export function findEntry(editor, rowId) {
  return findLayer(editor, rowId)?.entry;
}

/**
 * 配置桥处理器（纯逻辑；由 web-api 用 guard + readJsonBody + writeJson 接线）。
 * Config bridge handler (pure logic; web-api wires it with the shared guard,
 * JSON body reader and writer, and the market row's webServer).
 * @param {{rows:Array<{rowId:string,schema:any}>, getConfigEditor:()=>any, log?:any}} opts
 * @returns {(body:any)=>Promise<any>} async action dispatcher, JSON-ready result
 */
export function makeConfigHandler({ rows, getConfigEditor, log = () => {} }) {
  const specsOf = new Map(rows.map((r) => [r.rowId, fieldSpecs(r.schema)]));

  const readRow = (rowId) => {
    const specs = specsOf.get(rowId) ?? [];
    const editor = getConfigEditor?.();
    const layer = findLayer(editor, rowId);
    const inherited = layer?.inherited ?? {};
    const override = layer?.override ?? {};
    const fields = specs.map((spec) => {
      // 生效值 = override 显式键（含显式 undefined=清除）> inherited > schema 默认。
      // Effective value: explicit override key (undefined = cleared back to
      // default), else inherited, else the schema default.
      let current;
      if (Object.prototype.hasOwnProperty.call(override, spec.key)) current = override[spec.key];
      else if (Object.prototype.hasOwnProperty.call(inherited, spec.key)) current = inherited[spec.key];
      else current = spec.default;
      return { ...spec, current: current === undefined ? spec.default : current, rowActive: Boolean(layer?.entry?.fiber) };
    });
    return { rowId, fields, entryFound: Boolean(layer?.entry) };
  };

  return async function handleConfig(body) {
    const action = body?.action;
    try {
      if (action === "get") {
        return { ok: true, rows: rows.map((r) => readRow(r.rowId)) };
      }
      if (action === "set") {
        // v0.9.7 三行模式：rowId 省略 = 【扇出】写入所有声明该 key 的行
        // （outputDir 同时存在于市场行与安全柜行，一次改齐符合直觉）；
        // 显式 rowId 只写该行。设置页卡片始终显式传 "dianshu"。
        // Omitting rowId fans the key out to every row declaring it
        // (outputDir spans market + safebox rows); the settings card
        // always passes its own rowId explicitly.
        const rowIdArg = body?.rowId == null ? "" : String(body.rowId);
        const key = String(body?.key ?? "");
        let targets;
        if (rowIdArg) {
          if (!specsOf.has(rowIdArg)) throw new Error(`未知组件 / unknown row: ${rowIdArg}`);
          targets = [rowIdArg];
        } else {
          targets = rows
            .filter((r) => (specsOf.get(r.rowId) ?? []).some((f) => f.key === key))
            .map((r) => r.rowId);
          if (targets.length === 0) throw new Error(`未知字段（没有任何组件行声明 ${key}）/ unknown field: ${key}`);
        }
        const editor = getConfigEditor?.();
        if (typeof editor?.edit !== "function") throw new Error("配置编辑器不可用 / configEditor unavailable");
        const results = [];
        for (const rowId of targets) {
          const spec = (specsOf.get(rowId) ?? []).find((f) => f.key === key);
          if (!spec) throw new Error(`未知字段 / unknown field: ${key} (${rowId})`);
          const entry = findEntry(editor, rowId);
          if (!entry) throw new Error(`组件行未激活，无法写入 / row not active: ${rowId}`);
          // value === null → 删除自定义键，回落 schema 默认。
          // null deletes the own key so the schema default re-asserts.
          const next = body?.value === null ? null : coerceValue(spec, body?.value);
          await editor.edit(entry, (current) => {
            const base = current && typeof current === "object" ? { ...current } : {};
            if (next === null) delete base[key];
            else base[key] = next;
            return base;
          });
          results.push({ rowId, value: next });
        }
        return { ok: true, key, results };
      }
      throw new Error(`未知操作 / unknown action: ${String(action)}`);
    } catch (err) {
      log(`config bridge failed: ${String(err?.message ?? err)}`);
      return { ok: false, message: String(err?.message ?? err) };
    }
  };
}
