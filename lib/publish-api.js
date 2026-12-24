/**
 * 发布数据用到的服务端接口（网站发布流程的后端契约）。
 * Publish-related server APIs.
 *
 * 与「浏览/下载」用的 client.js 分开维护：这里的接口都在发布链路上，
 * 参数形状更贴近站点发布向导，改动频率也不同。
 *
 * 信封约定：主站接口 resultCode === 100 视为成功；DSBox 侧 200/100 都算成功。
 * 认证：自定义 `token` 请求头（不是 Authorization），带站点校验用的 Origin/Referer。
 *
 * Author: zhyyao
 */
import { activeEnv, siteBase } from "./env.js";
import { DATASET_STATUS, canDelete, canOffline, canRelist, datasetStatusLabel } from "./dataset-status.js";

/** 生产主站地址（兼容导出；运行期默认走 activeEnv().api） */
const DEFAULT_API_BASE = "https://api.dianshudata.com";
/** 请求超时：上传元信息与上链接口都会慢，给足 10 分钟 */
const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000;
/** 站点网关的用户代理（服务端按这个值判断客户端类型） */
const USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 " +
  "(KHTML, like Gecko) DianshuClient/1.0.0";

/**
 * 按正文形态猜说明格式：出现 HTML 标签按 html，否则 markdown。
 * 与站点编辑页的正则判定同款（/<\/?[a-z][\s\S]*>/i 的简化实现）。
 * @param {string} desc
 * @returns {"html"|"markdown"}
 */
function detectDescFormat(desc) {
  return /<\/?[a-z][\s\S]*>/i.test(String(desc ?? "")) ? "html" : "markdown";
}

/**
 * 创建发布 API 客户端。
 *
 * @param {object} opts
 * @param {() => string} [opts.getApiBase] 主站 API 地址
 * @param {() => Promise<string>|string} opts.getToken 取登录 token
 * @param {Function} [opts.fetchImpl] 注入 fetch（测试用）
 * @param {(msg:string)=>void} [opts.log] 日志
 * @returns {object} 发布链路用到的接口集合
 */
export function createPublishApi(opts) {
  const {
    getApiBase = () => activeEnv().api,
    getToken,
    fetchImpl = (...a) => globalThis.fetch(...a),
    log = () => {},
  } = opts;

  /**
   * 带 token 的 POST，返回信封里的 data。
   * @param {string} path 以 / 开头的路径
   * @param {object|null} body 请求体
   * @param {object} [options]
   * @param {(json:any)=>boolean} [options.ok] 成功判定（默认 resultCode===100）
   * @param {string} [options.errPrefix] 错误前缀
   * @param {AbortSignal} [options.signal] 取消信号
   * @returns {Promise<any>}
   */
  async function post(path, body, options = {}) {
    const { ok = (json) => json?.resultCode === 100, errPrefix = "请求失败", signal } = options;
    const token = await (typeof getToken === "function" ? getToken() : "");
    if (!token) throw new Error("未登录：发布数据需要典枢登录态");

    const url = getApiBase().replace(/\/$/, "") + path;
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(new Error("timeout")), DEFAULT_TIMEOUT_MS);
    const onAbort = () => ac.abort(signal?.reason);
    if (signal) {
      if (signal.aborted) {
        clearTimeout(timer);
        throw new Error(`${errPrefix}: 请求已取消 / cancelled`);
      }
      signal.addEventListener("abort", onAbort, { once: true });
    }

    let resp;
    try {
      resp = await fetchImpl(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "User-Agent": USER_AGENT,
          // 站点网关会校验 Origin/Referer，与浏览/下载接口同款（随环境切换）
          Origin: siteBase(),
          Referer: `${siteBase()}/`,
          Accept: "application/json, text/plain, */*",
          token,
        },
        body: body === null || body === undefined ? undefined : JSON.stringify(body),
        signal: ac.signal,
      });
    } catch (err) {
      clearTimeout(timer);
      if (signal) signal.removeEventListener("abort", onAbort);
      throw new Error(`${errPrefix}: ${err?.message ?? String(err)}`);
    }
    // 注意：清理必须等到 body 读完——服务端可能先回头、再慢慢吐 body，
    // 之前在这里就 clearTimeout，等于只保护了「拿响应头」这一步。
    let raw;
    try {
      raw = await resp.text();
    } finally {
      clearTimeout(timer);
      if (signal) signal.removeEventListener("abort", onAbort);
    }
    if (resp.status !== 200) throw new Error(`${errPrefix}: HTTP ${resp.status} ${raw.slice(0, 200)}`);

    let json;
    try {
      json = JSON.parse(raw);
    } catch {
      throw new Error(`${errPrefix}: 响应不是合法 JSON`);
    }
    if (!ok(json)) {
      const reason = json?.resultDesc || json?.message || raw.slice(0, 200);
      const code = json?.resultCode;
      throw new Error(`${errPrefix}: ${reason}${code !== undefined ? `（resultCode=${code}）` : ""}`);
    }
    return json?.data;
  }

  return {
    /**
     * 发布 / 更新数据。
     *
     * 必填要点（观众视角）：
     *   datasetName 名称、price 价格（元）、pattern 交付形态（download/api/db）、
     *   datasetSize 压缩后大小（= .sealed 文件字节数）、metaJson 明文元信息、
     *   auditParam 审计参数、imageList 封面（服务端要求非空数组）、
     *   securityLevel 安全等级、sealedFileUri/metaFileUri DOS 逻辑地址。
     *
     * @param {object} body
     * @param {AbortSignal} [signal]
     * @returns {Promise<{datasetId:number, datasetCode:string}>}
     */
    async putData(body, signal) {
      return post("/dataset/new/save", body, { errPrefix: "发布数据失败", signal });
    },

    /**
     * 托管算法列表（每条带典公钥，发布时取第一条当 PKEY）。
     * @returns {Promise<{id:number,publicKey:string,uploadUrl?:string}[]>}
     */
    async getAlgorithmList(signal) {
      const data = await post("/data/trusteeship/list", null, { errPrefix: "查询托管算法失败", signal });
      return Array.isArray(data) ? data : [];
    },

    /**
     * 可评估算法（发布向导里的「算法」下拉）。
     *
     * 注意 pattern 是**文件后缀**（zip / csv / txt / docx…），不是「交付形态」：
     * 站点 EditDataInfoForm 是从选中文件的名字里截后缀塞进 pattern 的。
     * 后端按 estimate_algorithm.pattern 匹配；匹配不到就返回 null 或平台内部占位条目
     * （例如 pattern=download 会返回 id=305「发布数据的算法」，algorithmName 为空），
     * 那种条目不能当评估算法用，否则评估任务会跑空。
     *
     * @param {string} pattern 文件后缀，如 zip / csv / txt
     * @param {"SL_PERMISSIVE"|"SL_SECURED"|"SL_ADJUSTING"} [securityLevel] 安全等级（站点查询时一并带上）
     * @param {AbortSignal} [signal]
     * @returns {Promise<{id:number,algorithmName:string,hash:string}[]>}
     */
    async getAssessmentAlgorithm(pattern, securityLevel, signal) {
      const body = securityLevel ? { pattern, securityLevel } : { pattern };
      const data = await post("/algorithm/QueryAssessmentAlgorithm", body, {
        errPrefix: "查询评估算法失败",
        signal,
      });
      return Array.isArray(data) ? data : [];
    },

    /**
     * 上传一张图片（封面等），返回可公网访问的 URL。
     * 站点用 /common/upload（multipart），发布接口的 imageList 只认这种 HTTPS 地址。
     *
     * @param {string} filePath 本地图片路径
     * @param {AbortSignal} [signal]
     * @returns {Promise<string>}
     */
    async uploadFile(filePath, signal) {
      const fs = await import("node:fs");
      const path = await import("node:path");
      const buf = fs.readFileSync(filePath);
      const form = new FormData();
      // Node 18+ 内置 FormData/Blob；文件名必须带，否则服务端判不出类型
      form.append("file", new Blob([buf]), path.basename(filePath));

      const token = await (typeof getToken === "function" ? getToken() : "");
      if (!token) throw new Error("未登录：上传文件需要典枢登录态");
      // 图片上传同样要能取消/超时，否则封面阶段会挂死且无法中断
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(new Error("timeout")), DEFAULT_TIMEOUT_MS);
      const onAbort = () => ac.abort(signal?.reason);
      if (signal) {
        if (signal.aborted) {
          clearTimeout(timer);
          throw new Error("上传文件失败: 请求已取消 / cancelled");
        }
        signal.addEventListener("abort", onAbort, { once: true });
      }
      let raw;
      let status;
      try {
        const resp = await fetchImpl(getApiBase().replace(/\/$/, "") + "/common/upload", {
          method: "POST",
          headers: {
            token,
            Origin: siteBase(),
            Referer: `${siteBase()}/`,
            Accept: "application/json",
          },
          body: form,
          signal: ac.signal,
        });
        status = resp.status;
        raw = await resp.text();
      } catch (err) {
        throw new Error(`上传文件失败: ${err?.message ?? String(err)}`);
      } finally {
        clearTimeout(timer);
        if (signal) signal.removeEventListener("abort", onAbort);
      }
      if (status !== 200) throw new Error(`上传文件失败: HTTP ${status} ${raw.slice(0, 200)}`);
      let json;
      try {
        json = JSON.parse(raw);
      } catch {
        throw new Error("上传文件失败: 响应不是合法 JSON");
      }
      if (json?.resultCode !== 100 || !json?.data) {
        throw new Error(`上传文件失败: ${json?.resultDesc || "服务端未返回地址"}`);
      }
      // 站点可能返回字符串地址，也可能返回 { url } / [{ url }]——三种都认，别拼出 "[object Object]"
      const value = json.data?.url ?? json.data?.[0]?.url ?? json.data;
      if (typeof value !== "string" || !/^https?:\/\//i.test(value)) {
        throw new Error(`上传文件失败: 服务端返回的地址不可用（${JSON.stringify(json.data).slice(0, 120)}）`);
      }
      return value;
    },

    /**
     * 我的数据集详情（上下架前的状态判断用）。
     * POST /system/dataset/datasetDetail {datasetId}
     * @param {number} datasetId
     * @param {AbortSignal} [signal]
     * @returns {Promise<object>}
     */
    async getMyDatasetDetail(datasetId, signal) {
      const data = await post("/system/dataset/datasetDetail", { datasetId }, {
        errPrefix: "查询数据集详情失败",
        signal,
      });
      return data ?? {};
    },

    /**
     * 下架数据集（立即生效，市场不可见）。
     * POST /system/dataset/delist {datasetId}
     * @param {number} datasetId
     * @param {AbortSignal} [signal]
     */
    async delistDataset(datasetId, signal) {
      // 先看状态：已下架/审核中重复下架只会换来一句服务端报错，不如这里说清楚。
      // 拿不到状态（老数据缺字段）就直接提交，交给服务端判定，不擅自拒绝。
      const detail = await this.getMyDatasetDetail(datasetId, signal);
      const status = Number(detail?.datasetStatus);
      if (detail?.datasetStatus != null) {
        if (status === DATASET_STATUS.OFFLINE) {
          throw new Error("数据集已是下架状态，无需重复下架");
        }
        if (status === DATASET_STATUS.PENDING) {
          throw new Error("数据集正在审核中，不能下架；请等审核结束");
        }
        if (!canOffline(status)) {
          throw new Error(`当前状态不能下架：${datasetStatusLabel(status)}`);
        }
      }
      return post("/system/dataset/delist", { datasetId }, {
        errPrefix: "下架数据集失败",
        signal,
      });
    },

    /**
     * 重新上架：站点是「先取详情 → 再 save（带 id）」。
     * 保存后状态变为「待审核」，审核通过自动上架。
     * 这里补前置状态校验，已上架 / 审核中直接给出明确提示。
     * @param {number} datasetId
     * @param {AbortSignal} [signal]
     */
    async relistDataset(datasetId, signal) {
      const detail = await this.getMyDatasetDetail(datasetId, signal);
      const status = Number(detail?.datasetStatus);
      // 与站点列表页的二次确认一致：只有「已下架 / 审核不通过」才允许重新提交。
      // 已上架、审核中直接拒绝；其余未知状态不猜，原样透出让人看见。
      if (!canRelist(status)) {
        if (status === DATASET_STATUS.ON_SALE) {
          throw new Error("数据集已是上架状态，无需重复上架");
        }
        if (status === DATASET_STATUS.PENDING) {
          throw new Error("数据集正在审核中，请等待审核结果");
        }
        throw new Error(`当前状态不支持上架：${datasetStatusLabel(status)}`);
      }
      return post(
        "/dataset/new/save",
        {
          id: detail.id ?? datasetId,
          datasetName: detail.datasetName,
          price: detail.price,
          pattern: detail.pattern,
          datasetSize: detail.datasetSize,
          description: detail.description,
          rcrFromSeller: detail.rcrFromSeller,
          auditType: detail.auditType === 1 ? 1 : 0,
        },
        { errPrefix: "上架数据集失败", signal },
      );
    },

    /**
     * 查询数据集状态（上链轮询用）。
     * @param {string} datasetCode
     * @returns {Promise<{publishStatus:number}>}
     */
    async checkDatasetStatus(datasetCode, signal) {
      const data = await post("/dataset/check/dataset", { datasetCode }, {
        errPrefix: "查询数据集状态失败",
        signal,
      });
      return data ?? {};
    },

    /**
     * 删除数据集（不可逆）。站点仅允许对「已下架 / 审核不通过」的数据删除。
     * POST /system/dataset/deleteDataset {datasetId}
     * v0.11.2-dataset_listing delete
     * @param {number} datasetId
     * @param {AbortSignal} [signal]
     */
    async deleteDataset(datasetId, signal) {
      const detail = await this.getMyDatasetDetail(datasetId, signal);
      // 老数据缺 datasetStatus 时不拦，交给服务端判定（与 delist 一致）。
      if (detail?.datasetStatus != null) {
        const status = Number(detail.datasetStatus);
        if (status === DATASET_STATUS.ON_SALE) {
          throw new Error("数据集仍在架上，请先下架（action=offline）再删除");
        }
        if (status === DATASET_STATUS.PENDING) {
          throw new Error("数据集正在审核中，不能删除；请等审核结束");
        }
        if (!canDelete(status)) {
          throw new Error(`当前状态不能删除：${datasetStatusLabel(status)}`);
        }
      }
      return post("/system/dataset/deleteDataset", { datasetId }, {
        errPrefix: "删除数据集失败",
        signal,
      });
    },

    /**
     * 编辑数据集元数据：先取详情做基线，改动字段覆盖、缺省字段沿用，再走
     * /dataset/new/save（带 id）——与站点编辑页（EditData）同款流程。
     *
     * 站点编辑页的边界（对 bundle 的验证结论）：
     * - 文件后缀 pattern 输入框 disabled、编辑模式不重新选文件 → 这里原样回传；
     * - 高级选项（审核方式/可控交付）不渲染 → auditType 继承详情，不给改；
     * - 提交时站点会用 keystore 重签 estimateAlgorithmList，但该字段可选
     *   （实测省略它服务端照样接受）→ 不依赖 keystore，省略；
     * - imageList 必填非空；price 最小 0.1；rcrFromSeller 0~90（校验在调用方）。
     * 保存后 datasetStatus 变 3「待审核」（test 环境实测），需再过一轮审核。
     *
     * v0.11.2-dianshu_dataset_edit
     * @param {number} datasetId
     * @param {object} [edit] 改动集，字段全可选：
     *   datasetName / price / tag / description / descFormat /
     *   imageUrls（封面 URL 数组，整体替换）/ rcrFromSeller
     * @param {AbortSignal} [signal]
     * @returns {Promise<object>} save 返回的 data（datasetId / datasetCode / reChainFlag）
     */
    async editDataset(datasetId, edit = {}, signal) {
      const detail = await this.getMyDatasetDetail(datasetId, signal);
      const status = Number(detail?.datasetStatus);
      if (detail?.datasetStatus != null && status === DATASET_STATUS.PENDING) {
        throw new Error("数据集正在审核中，不能编辑；请等审核结束");
      }

      // ── 合并：改动优先，否则继承线上值 ──────────────────────
      const name = edit.datasetName != null && String(edit.datasetName).trim()
        ? String(edit.datasetName).trim()
        : detail.datasetName;
      const price = edit.price != null ? Number(edit.price) : detail.price;
      const tag = edit.tag != null ? String(edit.tag) : detail.tag;

      const hasNewDesc = edit.description != null && String(edit.description) !== "";
      const desc = hasNewDesc ? String(edit.description) : detail.description;
      // 格式判定优先级：显式指定 > 改了正文按正文形态 > 继承详情 > 兜底判定。
      let format = edit.descFormat != null
        ? String(edit.descFormat)
        : hasNewDesc
          ? detectDescFormat(desc)
          : detail.descFormat;
      if (format !== "html" && format !== "markdown") format = detectDescFormat(desc);

      let images = Array.isArray(detail.imageList) ? detail.imageList : [];
      if (Array.isArray(edit.imageUrls) && edit.imageUrls.length) {
        images = edit.imageUrls.map((u, i) => ({ imageUrl: String(u), imageOrder: i + 1 }));
      }
      if (!images.length) {
        throw new Error("数据集缺少封面图，编辑要求至少一张封面；请先在编辑里补传封面");
      }

      const body = {
        id: detail.id ?? datasetId,
        datasetName: name,
        price,
        pattern: detail.pattern, // 文件后缀不可改，原样回传
        tag,
        description: desc,
        descFormat: format,
        imageList: images,
        auditType: detail.auditType === 1 ? 1 : 0,
      };
      // 站点仅在有值时携带 datasetSize / 保持 rcrFromSeller 的「未设置 ≠ 0」语义。
      if (typeof detail.datasetSize === "number") body.datasetSize = detail.datasetSize;
      if (edit.rcrFromSeller != null) body.rcrFromSeller = Number(edit.rcrFromSeller);
      else if (detail.rcrFromSeller != null) body.rcrFromSeller = detail.rcrFromSeller;

      return post("/dataset/new/save", body, { errPrefix: "编辑数据集失败", signal });
    },

    /** 初始化链上交易参数（发布走 createStaticData） */
    async initDataTransaction(signal, functionName = "createStaticData") {
      return post("/chain/transaction/initDataTransaction", { functionName }, {
        errPrefix: "初始化链上交易失败",
        signal,
      });
    },

    /** 上链前 dry-run（估算 gas，不广播） */
    async dryRunDataTransaction(params, signal) {
      return post("/chain/transaction/dryRunDataTransaction", params, {
        errPrefix: "链上交易 dry-run 失败",
        signal,
      });
    },

    /** 广播已签名交易 */
    async sendDataTransaction(params, signal, functionName = "createStaticData") {
      return post("/chain/transaction/sendDataTransaction", { ...params, functionName }, {
        errPrefix: "发送链上交易失败",
        signal,
      });
    },
  };
}

/**
 * 计算文件 MD5（发布时服务端要校验 .sealed 与 meta.json 的 MD5）。
 * @param {string} filePath
 * @returns {Promise<string>} 32 位小写十六进制
 */
export async function md5File(filePath) {
  const { createHash } = await import("node:crypto");
  const fs = await import("node:fs");
  const hash = createHash("md5");
  return new Promise((resolve, reject) => {
    const stream = fs.createReadStream(filePath);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("error", reject);
    stream.on("end", () => resolve(hash.digest("hex")));
  });
}

export { USER_AGENT };
