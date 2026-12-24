/**
 * 数据集上下架状态（与站点 datasetStatus 对齐）。
 * Dataset listing status, aligned with the site's `datasetStatus` field.
 *
 * 后端语义（`/system/dataset/datasetList` 返回的 datasetStatus）：
 *   1 已上架   —— 市场上可见、可购买
 *   2 已下架   —— 卖家主动下架，市场不可见，可重新上架
 *   3 待审核   —— 新发布 / 重新上架后等待平台审核
 *   4 审核不通过 —— 审核被拒，可修改后重新提交
 *
 * 放到独立模块是为了让工具层、格式化层、测试共用同一套常量，
 * 避免各处散落魔法数字（新增状态时只改这里）。
 */

/** 状态枚举 / status enum. */
export const DATASET_STATUS = Object.freeze({
  ON_SALE: 1,
  OFFLINE: 2,
  PENDING: 3,
  REJECTED: 4,
});

const LABELS = Object.freeze({
  [DATASET_STATUS.ON_SALE]: "已上架",
  [DATASET_STATUS.OFFLINE]: "已下架",
  [DATASET_STATUS.PENDING]: "待审核",
  [DATASET_STATUS.REJECTED]: "审核不通过",
});

/**
 * 状态值 → 中文标签。
 * @param {unknown} status 后端返回的 datasetStatus（可能是字符串）
 * @returns {string} 未知值原样展示，避免吞掉新状态的线索
 */
export function datasetStatusLabel(status) {
  const n = Number(status);
  if (Number.isFinite(n) && LABELS[n]) return LABELS[n];
  return status === undefined || status === null || status === ""
    ? "未标注"
    : `未知(${status})`;
}

/**
 * 能否下架：只有「已上架」才有意义。
 * 待审核 / 已下架 / 审核不通过 都不做无谓请求。
 * @param {unknown} status
 * @returns {boolean}
 */
export function canOffline(status) {
  return Number(status) === DATASET_STATUS.ON_SALE;
}

/**
 * 能否重新上架：已下架、审核不通过可以；已上架、审核中不行。
 * @param {unknown} status
 * @returns {boolean}
 */
export function canRelist(status) {
  const n = Number(status);
  return n === DATASET_STATUS.OFFLINE || n === DATASET_STATUS.REJECTED;
}

/**
 * 能否删除：已下架、审核不通过可以；已上架要先下架，审核中不可删。
 * 站点「我的数据」页只对已下架数据显示删除按钮，审核不通过同样允许删。
 * v0.11.2-dataset_listing delete
 * @param {unknown} status
 * @returns {boolean}
 */
export function canDelete(status) {
  const n = Number(status);
  return n === DATASET_STATUS.OFFLINE || n === DATASET_STATUS.REJECTED;
}