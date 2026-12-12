const COS = require('cos-nodejs-sdk-v5');
const { CommonClient } = require('tencentcloud-sdk-nodejs-common');
const path = require('path');
const fs = require('fs');
const fsPromises = require('fs').promises;
const crypto = require('crypto');

let _pLimit;
const getPLimit = async () => {
  if (!_pLimit) _pLimit = (await import('p-limit')).default;
  return _pLimit;
};

const RETRY_OPTIONS = { retries: 3, factor: 2, minTimeout: 1000 };
const CDN_PURGE_BATCH_SIZE = 1000;
const COS_DELETE_BATCH_SIZE = 1000;
const EDGEONE_PURGE_BATCH_SIZE = 500;
const MIN_CONCURRENCY = 1;
const MAX_CONCURRENCY = 50;

/**
 * 日志辅助函数
 * @param {Object} config - 配置对象
 * @param {string} prefix - 日志前缀
 * @param {string} message - 日志消息
 */
const log = (config, prefix, message) => {
  if (config.enableLog) {
    console.info(`[${prefix}] [${new Date().toISOString()}] ${message}`);
  }
};

/**
 * 错误日志
 * @param {string} prefix - 日志前缀
 * @param {string} message - 日志消息
 * @param  {...any} args - 附加参数
 */
const errorLog = (prefix, message, ...args) => {
  console.error(`[${prefix}] [${new Date().toISOString()}] ${message}`, ...args);
};

/**
 * 判断错误是否值得重试：永久性的 4xx 直接失败，429/408 和 5xx 才重试
 * @param {any} error - 捕获的错误
 * @returns {boolean}
 */
const isRetryableError = (error) => {
  const status = error?.statusCode ?? error?.status;
  if (typeof status === 'number') return status === 408 || status === 429 || status >= 500;
  return true;
};

/**
 * 异步重试工具函数
 * @param {Function} fn - 返回 Promise 的函数
 * @param {Object} opts - retry 选项，可传 shouldRetry 覆盖默认判断
 * @returns {Promise<any>}
 */
const withRetry = async (fn, opts = RETRY_OPTIONS) => {
  const { retries = 3, factor = 2, minTimeout = 1000, shouldRetry = isRetryableError } = opts;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      return await fn();
    } catch (error) {
      if (attempt === retries || !shouldRetry(error)) throw error;
      const delay = minTimeout * Math.pow(factor, attempt);
      await new Promise(resolve => setTimeout(resolve, delay));
    }
  }
};

/**
 * 校验 Hexo 部署配置
 * @param {Object} hexo - Hexo 实例
 * @returns {Object|null} 配置对象，校验失败返回 null
 */
const validateConfig = (hexo) => {
  const config = hexo.config.deploy;
  if (!config) {
    errorLog('配置', '未找到 deploy 配置，请在 _config.yml 中配置');
    return null;
  }

  const isValidDomain = (value) => {
    if (typeof value !== 'string' || !value.trim()) return false;
    try {
      const url = new URL(value);
      return ['http:', 'https:'].includes(url.protocol)
        && !url.username && !url.password
        && url.hostname.includes('.') && /^[a-z0-9.-]+$/i.test(url.hostname)
        && (url.pathname === '/' || url.pathname === '')
        && !url.search && !url.hash;
    } catch {
      return false;
    }
  };

  const required = ['secret_id', 'secret_key', 'bucket', 'region', 'upload_dir'];
  const errors = [];

  required.forEach(item => {
    const value = config[item];
    if (typeof value !== 'string' || !value.trim()) errors.push(`缺少配置项: ${item}`);
    else if (value === `your_${item}`) errors.push(`未正确配置: ${item}`);
  });

  const cache_type = config.cache_type || 'cdn';
  if (!['edgeone', 'cdn'].includes(cache_type)) {
    errors.push(`不支持的缓存类型 "${cache_type}"，请使用 "edgeone" 或 "cdn"`);
  }

  if (config.cdn_domains != null && !Array.isArray(config.cdn_domains)) {
    errors.push('cdn_domains 必须为数组');
  }
  const cdnDomains = Array.isArray(config.cdn_domains) ? config.cdn_domains : [];
  cdnDomains.forEach((item, index) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      errors.push(`cdn_domains[${index}] 必须为对象`);
      return;
    }
    if (!item.domain) {
      errors.push(`cdn_domains[${index}] 缺少 domain 字段`);
    } else if (!isValidDomain(item.domain)) {
      errors.push(`cdn_domains[${index}] 的 domain 格式不合法: ${item.domain}`);
    }
    if (item.ignore_paths != null) {
      if (!Array.isArray(item.ignore_paths)) {
        errors.push(`cdn_domains[${index}] 的 ignore_paths 必须为数组`);
      } else {
        item.ignore_paths.forEach(p => {
          if (typeof p !== 'string' || !p.trim()) {
            errors.push(`cdn_domains[${index}] 的 ignore_paths 元素必须为非空字符串`);
          }
        });
      }
    }
    if (item.ignore_extensions != null) {
      if (!Array.isArray(item.ignore_extensions)) {
        errors.push(`cdn_domains[${index}] 的 ignore_extensions 必须为数组`);
      } else {
        item.ignore_extensions.forEach(ext => {
          if (typeof ext !== 'string') {
            errors.push(`cdn_domains[${index}] 的 ignore_extensions 中 "${ext}" 必须为字符串`);
          } else if (!ext.startsWith('.')) {
            errors.push(`cdn_domains[${index}] 的 ignore_extensions 中 "${ext}" 必须以 "." 开头`);
          }
        });
      }
    }
  });

  if (config.concurrency != null && typeof config.concurrency !== 'number') {
    errors.push('concurrency 必须为数字');
  }
  const rawConcurrency = typeof config.concurrency === 'number' ? config.concurrency : 10;
  if (!Number.isFinite(rawConcurrency)) errors.push('concurrency 必须为有效数字');

  if (errors.length) {
    errorLog('配置', '校验失败:');
    errors.forEach(error => console.error(`  - ${error}`));
    return null;
  }

  return {
    secretId: config.secret_id,
    secretKey: config.secret_key,
    bucket: config.bucket,
    region: config.region,
    uploadDir: path.join(hexo.base_dir, config.upload_dir),
    cache_type: cache_type,
    cdnDomains: cdnDomains.map(item => ({
      domain: item.domain,
      ignorePaths: (item.ignore_paths || []).filter(p => p).map(segment => {
        let normalized = segment.startsWith('/') ? segment.slice(1) : segment;
        return normalized.endsWith('/') ? normalized.slice(0, -1) : normalized;
      }),
      ignoreExtensions: (item.ignore_extensions || []).map(ext => ext.toLowerCase())
    })),
    removeRemoteFiles: config.remove_remote_files || false,
    refreshIndexPage: config.refresh_index_page || false,
    concurrency: Math.max(MIN_CONCURRENCY, Math.min(rawConcurrency, MAX_CONCURRENCY)),
    enableLog: config.enable_log || false
  };
};

/**
 * 初始化 COS、CDN 和 EdgeOne 客户端
 * @param {Object} config - 配置对象
 * @returns {Object} 客户端对象
 */
const initClients = (config) => {
  const clientConfig = { credential: { secretId: config.secretId, secretKey: config.secretKey }, region: '' };
  return {
    cos: new COS({ SecretId: config.secretId, SecretKey: config.secretKey }),
    cdn: new CommonClient('cdn.tencentcloudapi.com', '2018-06-06', clientConfig),
    edgeone: new CommonClient('teo.tencentcloudapi.com', '2022-09-01', clientConfig)
  };
};

/**
 * 流式计算文件 MD5 值
 * @param {string} filePath - 本地文件路径
 * @returns {Promise<string>} MD5 值
 */
const calculateMD5 = (filePath) => {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('md5');
    const stream = fs.createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
    stream.on('error', reject);
  });
};

/**
 * 从 headObject 结果提取可用于比对的 MD5。
 * 优先使用本插件写入的自定义元数据；老对象回退到 ETag（仅单次上传时等于 MD5）。
 * @param {Object} data - headObject 返回值
 * @returns {string|undefined}
 */
const getRemoteMd5 = (data) => {
  const headers = data?.headers || {};
  const meta = headers['x-cos-meta-md5'] ?? data?.['x-cos-meta-md5'];
  if (typeof meta === 'string' && meta) return meta;
  const etag = data?.ETag;
  return typeof etag === 'string' && /^"?[a-f0-9]{32}"?$/i.test(etag)
    ? etag.replace(/"/g, '')
    : undefined;
};

/**
 * 递归获取目录下所有文件
 * @param {string} dir - 目录路径
 * @returns {Promise<string[]>} 文件路径数组
 */
const getFiles = async (dir) => {
  const entries = await fsPromises.readdir(dir, { withFileTypes: true });
  const files = await Promise.all(entries.map(async (entry) => {
    const res = path.resolve(dir, entry.name);
    // 只处理普通文件和目录：符号链接可能指向目录外或形成循环，导致越界上传/无限递归
    if (entry.isSymbolicLink() || (!entry.isFile() && !entry.isDirectory())) return [];
    return entry.isDirectory() ? getFiles(res) : [res];
  }));
  return files.flat();
};

/**
 * 获取 COS 存储桶中的文件列表
 * @param {COS} cos - COS 客户端
 * @param {Object} config - 配置对象
 * @returns {Promise<string[]>} 文件 Key 数组
 */
const listCosFiles = async (cos, config) => {
  let contents = [];
  let continuationToken;
  do {
    const data = await new Promise((resolve, reject) => {
      cos.getBucket({ Bucket: config.bucket, Region: config.region, ContinuationToken: continuationToken }, (err, data) => {
        err ? reject(err) : resolve(data);
      });
    });
    if (data.Contents) contents = contents.concat(data.Contents);
    continuationToken = data.NextContinuationToken;
  } while (continuationToken);
  return contents.filter(item => !item.Key.endsWith('/')).map(item => item.Key);
};

/**
 * 上传文件到 COS，支持重试
 * @param {COS} cos - COS 客户端
 * @param {Object} config - 配置对象
 * @param {string} key - 文件 Key
 * @param {string} filePath - 本地文件路径
 * @param {string} md5 - 本地文件 MD5，写入自定义元数据供后续比对
 * @returns {Promise<void>}
 */
const uploadFile = async (cos, config, key, filePath, md5) => {
  await withRetry(async () => {
    await cos.putObject({
      Bucket: config.bucket,
      Region: config.region,
      Key: key,
      Body: fs.createReadStream(filePath),
      Headers: { 'x-cos-meta-md5': md5 }
    });
    log(config, '上传', `成功: ${key}`);
  });
};

/**
 * 删除 COS 中的文件（分批 + 重试）
 * @param {COS} cos - COS 客户端
 * @param {Object} config - 配置对象
 * @param {string[]} keys - 要删除的文件 Key 数组
 * @returns {Promise<void>}
 */
const deleteCosFiles = async (cos, config, keys) => {
  if (!keys.length) return;
  for (let i = 0; i < keys.length; i += COS_DELETE_BATCH_SIZE) {
    const batch = keys.slice(i, i + COS_DELETE_BATCH_SIZE);
    await withRetry(async () => {
      await cos.deleteMultipleObject({
        Bucket: config.bucket,
        Region: config.region,
        Objects: batch.map(key => ({ Key: key }))
      });
      log(config, '删除', `完成 ${batch.length} 个远程文件`);
    });
  }
};

/**
 * 刷新 CDN 缓存（分批 + 重试）
 * @param {CommonClient} cdn - CDN 客户端
 * @param {Object} config - 配置对象
 * @param {string[]} urls - URL 数组
 * @returns {Promise<void>}
 */
const purgeCdnCache = async (cdn, config, urls) => {
  for (let i = 0; i < urls.length; i += CDN_PURGE_BATCH_SIZE) {
    const batchUrls = urls.slice(i, i + CDN_PURGE_BATCH_SIZE);
    await withRetry(async () => {
      await cdn.request('PurgeUrlsCache', { Urls: batchUrls });
      log(config, 'CDN刷新', `提交 ${batchUrls.length} 个 URL`);
    });
  }
};

/**
 * 判断 hostname 是否等于或属于 zoneName 的子域（避免 endsWith 误配 notexample.com）
 * @param {string} hostname - URL 主机名
 * @param {string} zoneName - EdgeOne 站点名
 * @returns {boolean}
 */
const isSameOrSubdomain = (hostname, zoneName) => {
  const host = String(hostname || '').toLowerCase().replace(/\.$/, '');
  const zone = String(zoneName || '').toLowerCase().replace(/^\*\./, '').replace(/\.$/, '');
  return Boolean(host && zone) && (host === zone || host.endsWith(`.${zone}`));
};

/**
 * 按最长站点名匹配 Zone，兼顾多级子域站点
 * @param {Object[]} zones - DescribeZones 返回的全部站点
 * @param {string} hostname - URL 主机名
 * @returns {Object|undefined}
 */
const findEdgeOneZone = (zones, hostname) => zones
  .filter(zone => zone?.ZoneId && zone.ZoneName && isSameOrSubdomain(hostname, zone.ZoneName))
  .sort((a, b) => b.ZoneName.length - a.ZoneName.length)[0];

/**
 * 分页获取全部 EdgeOne 站点（DescribeZones 默认只返回 20 条）
 * @param {CommonClient} edgeone - EdgeOne 客户端
 * @returns {Promise<Object[]>}
 */
const listEdgeOneZones = async (edgeone) => {
  const zones = [];
  let offset = 0;
  let total = Infinity;
  while (offset < total) {
    const response = await edgeone.request('DescribeZones', { Offset: offset, Limit: 100 });
    const page = Array.isArray(response?.Zones) ? response.Zones : [];
    zones.push(...page.filter(zone => zone?.ZoneId && zone.ZoneName));
    total = Number.isFinite(Number(response?.TotalCount)) ? Number(response.TotalCount) : page.length;
    if (!page.length) break;
    offset += page.length;
  }
  return zones;
};

/**
 * 刷新 EdgeOne 缓存（按 Zone 分组，支持多域名独立处理）
 * @param {CommonClient} edgeone - EdgeOne 客户端
 * @param {Object} config - 配置对象
 * @param {string[]} urls - URL 数组
 * @returns {Promise<number>} 成功提交的刷新目标数量
 */
const purgeEdgeOneCache = async (edgeone, config, urls) => {
  const invalidUrls = urls.filter(u => {
    try { new URL(u); return false; } catch { return true; }
  });
  if (invalidUrls.length) {
    throw new Error(`EdgeOne 无效的 URL: ${invalidUrls.join(', ')}`);
  }

  let allZones;
  try {
    allZones = await listEdgeOneZones(edgeone);
  } catch (error) {
    throw new Error(`获取 EdgeOne Zone 列表失败: ${error.message}`);
  }

  // 按实际匹配到的 Zone 分组，不再用 eTLD+1 猜测主域名
  const groups = new Map();
  const unmatchedHosts = new Set();
  urls.forEach(url => {
    const hostname = new URL(url).hostname;
    const zone = findEdgeOneZone(allZones, hostname);
    if (!zone) {
      unmatchedHosts.add(hostname);
      return;
    }
    if (!groups.has(zone.ZoneId)) groups.set(zone.ZoneId, { zoneName: zone.ZoneName, urls: [] });
    groups.get(zone.ZoneId).urls.push(url);
  });

  const failures = [];
  if (unmatchedHosts.size) {
    failures.push(`未找到站点: ${[...unmatchedHosts].join(', ')}`);
  }

  let refreshedCount = 0;
  for (const [zoneId, { zoneName, urls: zoneUrls }] of groups) {
    let quota;
    try {
      const response = await withRetry(() => edgeone.request('DescribeContentQuota', { ZoneId: zoneId }));
      const quotas = Array.isArray(response?.PurgeQuota) ? response.PurgeQuota : [];
      const urlQuota = quotas.find(q => q?.Type === 'purge_url');
      const hostQuota = quotas.find(q => q?.Type === 'purge_host');
      quota = {
        batchLimit: Number(urlQuota?.Batch) || EDGEONE_PURGE_BATCH_SIZE,
        dailyAvailable: Number(urlQuota?.DailyAvailable) || 0,
        hostBatchLimit: Number(hostQuota?.Batch) || 1
      };
    } catch (error) {
      failures.push(`Zone ${zoneId} 获取配额失败: ${error.message}`);
      continue;
    }

    // 配额不足时回退到 Hostname 级刷新（免费版是最常见场景）
    const useHostPurge = zoneUrls.length > quota.dailyAvailable;
    const tasks = [];
    if (useHostPurge) {
      const hostnames = [...new Set(zoneUrls.map(u => new URL(u).hostname))];
      for (let i = 0; i < hostnames.length; i += quota.hostBatchLimit) {
        tasks.push({
          type: 'purge_host',
          targets: hostnames.slice(i, i + quota.hostBatchLimit),
          method: 'invalidate'
        });
      }
      log(config, 'EdgeOne', `Zone ${zoneId} (${zoneName}) 策略: 主机名级刷新，${zoneUrls.length} URL > 剩余配额 ${quota.dailyAvailable}`);
    } else {
      const batchSize = Math.min(quota.batchLimit, CDN_PURGE_BATCH_SIZE);
      for (let i = 0; i < zoneUrls.length; i += batchSize) {
        tasks.push({
          type: 'purge_url',
          targets: zoneUrls.slice(i, i + batchSize),
          method: 'delete'
        });
      }
      log(config, 'EdgeOne', `Zone ${zoneId} (${zoneName}) 策略: URL 级刷新，${tasks.length} 个任务`);
    }

    for (const task of tasks) {
      try {
        await withRetry(async () => {
          await edgeone.request('CreatePurgeTask', {
            ZoneId: zoneId,
            Type: task.type,
            Targets: task.targets,
            Method: task.method
          });
        });
        refreshedCount += task.targets.length;
        log(config, 'EdgeOne', `缓存提交成功: Type=${task.type}, 数量=${task.targets.length}`);
      } catch (error) {
        failures.push(`Zone ${zoneId} ${task.type} 刷新失败: ${error.message}`);
      }
    }
  }

  if (failures.length) throw new Error(`EdgeOne 缓存刷新未完成: ${failures.join('; ')}`);
  return refreshedCount;
};

/**
 * 构建缓存刷新 URL 列表
 * @param {string[]} changedFiles - 变更的文件 Key 数组
 * @param {Object} config - 配置对象
 * @returns {string[]} URL 数组
 */
const buildPurgeUrls = (changedFiles, config) => {
  const urls = [];
  config.cdnDomains.forEach(({ domain, ignorePaths, ignoreExtensions }) => {
    changedFiles.forEach(file => {
      if (ignorePaths.some(p => p && (file.startsWith(p + '/') || file === p))) return;
      if (ignoreExtensions.includes(path.extname(file).toLowerCase())) return;
      let urlFile = file === 'index.html' ? '/index.html' : file;
      const urlPath = config.refreshIndexPage && urlFile.endsWith('/index.html')
        ? urlFile.replace(/\/index\.html$/, '/')
        : urlFile;
      // 文件名中的 # ? % 等字符必须编码，否则会被当成 fragment/query 或被二次解码
      const encodedPath = urlPath.split('/').map(segment => encodeURIComponent(segment)).join('/');
      urls.push(new URL(encodedPath, domain).toString());
    });
  });
  return urls;
};

/**
 * 主逻辑：上传文件、同步远程文件、刷新缓存
 * @param {Object} config - 配置对象
 * @param {Object} clients - 客户端对象
 * @returns {Promise<void>}
 */
const main = async (config, clients) => {
  const { cos, cdn, edgeone } = clients;
  const pLimit = await getPLimit();
  const limit = pLimit(config.concurrency);
  const localFiles = await getFiles(config.uploadDir);
  const localFileKeys = new Set(localFiles.map(filePath => path.relative(config.uploadDir, filePath).replace(/\\/g, '/')));

  // 空目录通常意味着 hexo generate 失败或 upload_dir 配错，此时清理会误删整个站点
  if (config.removeRemoteFiles && localFiles.length === 0) {
    throw new Error('本地上传目录为空，已中止远程文件清理，请检查 upload_dir 与 hexo generate 结果');
  }

  // 获取远程文件
  const remoteFiles = config.removeRemoteFiles ? await listCosFiles(cos, config) : [];

  // 上传变更文件（收集结果而非 push）
  const results = await Promise.all(localFiles.map(filePath => limit(async () => {
    const key = path.relative(config.uploadDir, filePath).replace(/\\/g, '/');
    if (key.startsWith('..') || path.isAbsolute(key)) {
      errorLog('上传', `跳过越界路径: ${filePath}`);
      return null;
    }

    const localMD5 = await calculateMD5(filePath);

    try {
      const data = await withRetry(() => cos.headObject({ Bucket: config.bucket, Region: config.region, Key: key }));
      if (getRemoteMd5(data) === localMD5) return null;
    } catch (error) {
      if (error.statusCode !== 404) throw error;
    }

    await uploadFile(cos, config, key, filePath, localMD5);
    return key;
  })));
  const changedFiles = results.filter(Boolean);

  // 删除多余远程文件
  let deletedCount = 0;
  if (config.removeRemoteFiles) {
    const filesToDelete = remoteFiles.filter(key => !localFileKeys.has(key));
    deletedCount = filesToDelete.length;
    log(config, '同步', `远程 ${remoteFiles.length} 个文件，本地 ${localFileKeys.size} 个文件，待删除 ${deletedCount} 个`);
    if (config.enableLog && deletedCount > 0) {
      filesToDelete.forEach(key => log(config, '删除', key));
    }
    await deleteCosFiles(cos, config, filesToDelete);
  }

  // 刷新缓存
  let refreshedCount = 0;
  if (config.cdnDomains.length && changedFiles.length) {
    const urls = buildPurgeUrls(changedFiles, config);

    if (config.cache_type === 'cdn') {
      await purgeCdnCache(cdn, config, urls);
      refreshedCount = urls.length;
    } else if (config.cache_type === 'edgeone') {
      refreshedCount = await purgeEdgeOneCache(edgeone, config, urls);
    }
  }

  log(config, '部署', `上传: ${changedFiles.length} 个文件 | 删除: ${deletedCount} 个文件 | 刷新: ${refreshedCount} 个 URL`);
  log(config, '部署', '完成！');
};

/**
 * Hexo 部署入口
 * @param {Object} hexo - Hexo 实例
 */
module.exports = async function () {
  const hexo = this;
  const config = validateConfig(hexo);
  if (!config) throw new Error('部署配置校验失败，已中止部署');

  const clients = initClients(config);
  try {
    await main(config, clients);
  } catch (error) {
    errorLog('部署', '失败:', error);
    // 必须向 Hexo/CLI 传播错误，否则 CI 会把失败的部署当成成功
    throw error;
  }
};

// 导出内部函数供测试使用
module.exports._validateConfig = validateConfig;
module.exports._calculateMD5 = calculateMD5;
module.exports._getFiles = getFiles;
module.exports._withRetry = withRetry;
module.exports._buildPurgeUrls = buildPurgeUrls;
module.exports._getRemoteMd5 = getRemoteMd5;
module.exports._main = main;
module.exports._purgeEdgeOneCache = purgeEdgeOneCache;
module.exports._isSameOrSubdomain = isSameOrSubdomain;
module.exports._findEdgeOneZone = findEdgeOneZone;
