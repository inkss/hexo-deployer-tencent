const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');

const deployer = require('../lib/deployer');
const {
  _validateConfig, _calculateMD5, _getFiles, _withRetry, _buildPurgeUrls,
  _getRemoteMd5, _main, _purgeEdgeOneCache, _isSameOrSubdomain, _findEdgeOneZone
} = deployer;

// ============================================================
// 测试工具：创建临时目录和文件
// ============================================================

function createTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'hexo-deployer-test-'));
}

function createFile(dir, relPath, content) {
  const fullPath = path.join(dir, relPath);
  const parentDir = path.dirname(fullPath);
  fs.mkdirSync(parentDir, { recursive: true });
  fs.writeFileSync(fullPath, content);
  return fullPath;
}

function makeHexo(config) {
  return {
    config: { deploy: config },
    base_dir: '/tmp/test-hexo'
  };
}

const VALID_CONFIG = {
  secret_id: 'AKIDxxxxxx',
  secret_key: 'xxxxxx',
  bucket: 'test-123',
  region: 'ap-guangzhou',
  upload_dir: 'public',
  cache_type: 'cdn',
  cdn_domains: [{ domain: 'https://example.com' }],
  concurrency: 5,
  enable_log: false
};

// ============================================================
// D1: 配置校验测试
// ============================================================

describe('validateConfig', () => {

  it('缺少必填项时返回 null', () => {
    const hexo = makeHexo({ secret_id: 'xxx' });
    assert.equal(_validateConfig(hexo), null);
  });

  it('placeholder 值视为未配置', () => {
    const hexo = makeHexo({ ...VALID_CONFIG, secret_id: 'your_secret_id' });
    assert.equal(_validateConfig(hexo), null);
  });

  it('无效 cache_type 返回 null', () => {
    const hexo = makeHexo({ ...VALID_CONFIG, cache_type: 'invalid' });
    assert.equal(_validateConfig(hexo), null);
  });

  it('cache_type 默认为 cdn', () => {
    const cfg = { ...VALID_CONFIG };
    delete cfg.cache_type;
    const result = _validateConfig(makeHexo(cfg));
    assert.notEqual(result, null);
    assert.equal(result.cache_type, 'cdn');
  });

  it('cdn_domains domain 格式不合法返回 null', () => {
    const hexo = makeHexo({ ...VALID_CONFIG, cdn_domains: [{ domain: 'not-a-url' }] });
    assert.equal(_validateConfig(hexo), null);
  });

  it('ignore_extensions 必须以 . 开头', () => {
    const hexo = makeHexo({ ...VALID_CONFIG, cdn_domains: [{ domain: 'https://example.com', ignore_extensions: ['jpg'] }] });
    assert.equal(_validateConfig(hexo), null);
  });

  it('ignore_extensions 非字符串返回 null', () => {
    const hexo = makeHexo({ ...VALID_CONFIG, cdn_domains: [{ domain: 'https://example.com', ignore_extensions: [123] }] });
    assert.equal(_validateConfig(hexo), null);
  });

  it('ignore_paths 非数组返回 null', () => {
    const hexo = makeHexo({ ...VALID_CONFIG, cdn_domains: [{ domain: 'https://example.com', ignore_paths: 'not-array' }] });
    assert.equal(_validateConfig(hexo), null);
  });

  it('正确配置返回标准化对象', () => {
    const result = _validateConfig(makeHexo(VALID_CONFIG));
    assert.notEqual(result, null);
    assert.equal(result.secretId, 'AKIDxxxxxx');
    assert.equal(result.bucket, 'test-123');
    assert.equal(result.region, 'ap-guangzhou');
    assert.equal(result.cache_type, 'cdn');
    assert.equal(result.concurrency, 5);
    assert.equal(result.cdnDomains.length, 1);
    assert.equal(result.cdnDomains[0].domain, 'https://example.com');
  });

  it('ignore_paths 标准化：去除首尾斜杠', () => {
    const cfg = {
      ...VALID_CONFIG,
      cdn_domains: [{ domain: 'https://example.com', ignore_paths: ['/static/', 'assets'] }]
    };
    const result = _validateConfig(makeHexo(cfg));
    assert.deepEqual(result.cdnDomains[0].ignorePaths, ['static', 'assets']);
  });

  it('ignore_extensions 转为小写', () => {
    const cfg = {
      ...VALID_CONFIG,
      cdn_domains: [{ domain: 'https://example.com', ignore_extensions: ['.PNG', '.mp4'] }]
    };
    const result = _validateConfig(makeHexo(cfg));
    assert.deepEqual(result.cdnDomains[0].ignoreExtensions, ['.png', '.mp4']);
  });
});

// ============================================================
// D7: 并发数边界测试
// ============================================================

describe('validateConfig - concurrency bounds', () => {

  it('concurrency 为 0 时修正为 1', () => {
    const result = _validateConfig(makeHexo({ ...VALID_CONFIG, concurrency: 0 }));
    assert.equal(result.concurrency, 1);
  });

  it('concurrency 为负数时修正为 1', () => {
    const result = _validateConfig(makeHexo({ ...VALID_CONFIG, concurrency: -5 }));
    assert.equal(result.concurrency, 1);
  });

  it('concurrency 过大时修正为 50', () => {
    const result = _validateConfig(makeHexo({ ...VALID_CONFIG, concurrency: 999 }));
    assert.equal(result.concurrency, 50);
  });

  it('concurrency 未设置时默认 10', () => {
    const cfg = { ...VALID_CONFIG };
    delete cfg.concurrency;
    const result = _validateConfig(makeHexo(cfg));
    assert.equal(result.concurrency, 10);
  });

  it('concurrency 在范围内保持原值', () => {
    const result = _validateConfig(makeHexo({ ...VALID_CONFIG, concurrency: 20 }));
    assert.equal(result.concurrency, 20);
  });
});

// ============================================================
// D2: calculateMD5 测试
// ============================================================

describe('calculateMD5', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = createTempDir();
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('计算已知内容的 MD5', async () => {
    const content = 'hello world';
    const filePath = createFile(tmpDir, 'test.txt', content);
    const expected = crypto.createHash('md5').update(content).digest('hex');

    const result = await _calculateMD5(filePath);
    assert.equal(result, expected);
  });

  it('空文件的 MD5', async () => {
    const filePath = createFile(tmpDir, 'empty.txt', '');
    const expected = crypto.createHash('md5').update('').digest('hex');

    const result = await _calculateMD5(filePath);
    assert.equal(result, expected);
  });

  it('大文件（>64KB）不报错', async () => {
    const content = Buffer.alloc(128 * 1024, 'a'); // 128KB
    const filePath = createFile(tmpDir, 'large.bin', content);

    const result = await _calculateMD5(filePath);
    assert.equal(typeof result, 'string');
    assert.equal(result.length, 32);
  });

  it('文件不存在时抛出错误', async () => {
    await assert.rejects(
      () => _calculateMD5(path.join(tmpDir, 'nonexistent.txt')),
      { code: 'ENOENT' }
    );
  });
});

// ============================================================
// D3: getFiles 测试
// ============================================================

describe('getFiles', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = createTempDir();
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('获取单个目录下的文件', async () => {
    createFile(tmpDir, 'a.txt', 'a');
    createFile(tmpDir, 'b.txt', 'b');

    const files = await _getFiles(tmpDir);
    assert.equal(files.length, 2);
    assert.ok(files.some(f => f.endsWith('a.txt')));
    assert.ok(files.some(f => f.endsWith('b.txt')));
  });

  it('递归获取嵌套目录下的文件', async () => {
    createFile(tmpDir, 'root.txt', 'root');
    createFile(tmpDir, 'sub/nested.txt', 'nested');
    createFile(tmpDir, 'sub/deep/file.txt', 'deep');

    const files = await _getFiles(tmpDir);
    assert.equal(files.length, 3);
  });

  it('空目录返回空数组', async () => {
    const files = await _getFiles(tmpDir);
    assert.deepEqual(files, []);
  });
});

// ============================================================
// D4: withRetry 测试
// ============================================================

describe('withRetry', () => {

  it('函数首次成功直接返回', async () => {
    const result = await _withRetry(async () => 42);
    assert.equal(result, 42);
  });

  it('函数失败 2 次后成功', async () => {
    let attempts = 0;
    const result = await _withRetry(async () => {
      attempts++;
      if (attempts < 3) throw new Error('fail');
      return 'success';
    }, { retries: 3, factor: 1, minTimeout: 10 });
    assert.equal(result, 'success');
    assert.equal(attempts, 3);
  });

  it('函数始终失败最终抛出错误', async () => {
    await assert.rejects(
      () => _withRetry(async () => { throw new Error('always fail'); }, { retries: 2, factor: 1, minTimeout: 10 }),
      /always fail/
    );
  });

  it('返回值可以是对象', async () => {
    const obj = { data: [1, 2, 3] };
    const result = await _withRetry(async () => obj);
    assert.deepEqual(result, obj);
  });
});

// ============================================================
// D5: buildPurgeUrls 测试
// ============================================================

describe('buildPurgeUrls', () => {

  const domain = (d = 'https://example.com') => ({
    cdnDomains: [{ domain: d, ignorePaths: [], ignoreExtensions: [] }],
    refreshIndexPage: false
  });
  const refresh = (d = 'https://example.com') => ({
    cdnDomains: [{ domain: d, ignorePaths: [], ignoreExtensions: [] }],
    refreshIndexPage: true
  });

  // ---------- 非 index.html 文件 ----------

  it('普通静态文件生成正确 URL', () => {
    const urls = _buildPurgeUrls(['css/style.css', 'js/app.js', 'img/logo.png'], domain());
    assert.deepEqual(urls, [
      'https://example.com/css/style.css',
      'https://example.com/js/app.js',
      'https://example.com/img/logo.png'
    ]);
  });

  it('非 index 的 html 文件保持原路径', () => {
    const urls = _buildPurgeUrls(['post.html', 'page.html', '404.html'], domain());
    assert.deepEqual(urls, [
      'https://example.com/post.html',
      'https://example.com/page.html',
      'https://example.com/404.html'
    ]);
  });

  it('子目录下非 index 的 html 文件保持原路径', () => {
    const urls = _buildPurgeUrls(['archives/2024.html', 'tags/hexo.html'], domain());
    assert.deepEqual(urls, [
      'https://example.com/archives/2024.html',
      'https://example.com/tags/hexo.html'
    ]);
  });

  // ---------- 根目录 index.html ----------

  it('refreshIndexPage=false 时根目录 index.html 映射为 /index.html', () => {
    const urls = _buildPurgeUrls(['index.html'], domain());
    assert.deepEqual(urls, ['https://example.com/index.html']);
  });

  it('refreshIndexPage=true 时根目录 index.html 映射为 /', () => {
    const urls = _buildPurgeUrls(['index.html'], refresh());
    assert.deepEqual(urls, ['https://example.com/']);
  });

  // ---------- 子目录 index.html ----------

  it('refreshIndexPage=false 时子目录 index.html 保持原路径', () => {
    const urls = _buildPurgeUrls(['about/index.html', 'blog/index.html'], domain());
    assert.deepEqual(urls, [
      'https://example.com/about/index.html',
      'https://example.com/blog/index.html'
    ]);
  });

  it('refreshIndexPage=true 时子目录 index.html 转为目录路径', () => {
    const urls = _buildPurgeUrls(['about/index.html', 'blog/index.html'], refresh());
    assert.deepEqual(urls, [
      'https://example.com/about/',
      'https://example.com/blog/'
    ]);
  });

  it('refreshIndexPage=true 时深层嵌套 index.html 转为目录路径', () => {
    const urls = _buildPurgeUrls(['blog/2024/01/index.html', 'docs/api/v2/index.html'], refresh());
    assert.deepEqual(urls, [
      'https://example.com/blog/2024/01/',
      'https://example.com/docs/api/v2/'
    ]);
  });

  // ---------- 混合场景：一次调用包含多种文件类型 ----------

  it('refreshIndexPage=true 混合文件：根 index + 子 index + 普通 html + 静态资源', () => {
    const files = [
      'index.html',                    // → /
      'about/index.html',              // → about/
      'archives/index.html',           // → archives/
      'post.html',                     // → post.html（不变）
      'css/style.css',                 // → css/style.css（不变）
      'js/app.js',                     // → js/app.js（不变）
      'img/photo.jpg'                  // → img/photo.jpg（不变）
    ];
    const urls = _buildPurgeUrls(files, refresh());
    assert.deepEqual(urls, [
      'https://example.com/',
      'https://example.com/about/',
      'https://example.com/archives/',
      'https://example.com/post.html',
      'https://example.com/css/style.css',
      'https://example.com/js/app.js',
      'https://example.com/img/photo.jpg'
    ]);
  });

  it('refreshIndexPage=false 混合文件：所有路径保持原样', () => {
    const files = [
      'index.html',
      'about/index.html',
      'post.html',
      'css/style.css'
    ];
    const urls = _buildPurgeUrls(files, domain());
    assert.deepEqual(urls, [
      'https://example.com/index.html',
      'https://example.com/about/index.html',
      'https://example.com/post.html',
      'https://example.com/css/style.css'
    ]);
  });

  // ---------- 内容变动 vs 不变：changedFiles 只包含变动文件 ----------

  it('仅内容变动的文件出现在刷新列表中', () => {
    // 模拟：index.html 和 style.css 内容变动，其他文件未变
    const changedFiles = ['index.html', 'css/style.css'];
    const urls = _buildPurgeUrls(changedFiles, domain());
    assert.deepEqual(urls, [
      'https://example.com/index.html',
      'https://example.com/css/style.css'
    ]);
  });

  it('仅一个文件变动时只刷新该文件的 URL', () => {
    const urls = _buildPurgeUrls(['about/index.html'], refresh());
    assert.deepEqual(urls, ['https://example.com/about/']);
  });

  // ---------- 文件重命名场景：删除旧 key + 上传新 key ----------

  it('重命名后旧文件名不应出现在刷新列表（新文件名应出现）', () => {
    // 模拟：post-2024-01-01.html 被重命名为 post-2024-01-02.html
    // changedFiles 只包含新文件
    const changedFiles = ['post-2024-01-02.html'];
    const urls = _buildPurgeUrls(changedFiles, domain());
    assert.deepEqual(urls, ['https://example.com/post-2024-01-02.html']);
    // 旧文件 post-2024-01-01.html 不在列表中，不会被 CDN 刷新
    // 远端删除由 remove_remote_files 逻辑处理
    assert.ok(!urls.some(u => u.includes('post-2024-01-01')));
  });

  it('重命名 index.html 子目录场景', () => {
    // 模拟：blog/old-slug/index.html → blog/new-slug/index.html
    const changedFiles = ['blog/new-slug/index.html'];
    const urls = _buildPurgeUrls(changedFiles, refresh());
    assert.deepEqual(urls, ['https://example.com/blog/new-slug/']);
  });

  // ---------- ignore_paths / ignore_extensions ----------

  it('ignore_paths 过滤匹配的文件', () => {
    const config = {
      cdnDomains: [{ domain: 'https://example.com', ignorePaths: ['static', 'vendor'], ignoreExtensions: [] }],
      refreshIndexPage: false
    };
    const urls = _buildPurgeUrls(['static/logo.png', 'vendor/lib.js', 'css/style.css'], config);
    assert.deepEqual(urls, ['https://example.com/css/style.css']);
  });

  it('ignore_paths 匹配精确目录名不会误匹配前缀相同的目录', () => {
    const config = {
      cdnDomains: [{ domain: 'https://example.com', ignorePaths: ['img'], ignoreExtensions: [] }],
      refreshIndexPage: false
    };
    // 'img' 在 ignorePaths 中，'images' 不应被过滤
    const urls = _buildPurgeUrls(['img/logo.png', 'images/banner.jpg'], config);
    assert.deepEqual(urls, ['https://example.com/images/banner.jpg']);
  });

  it('ignore_extensions 过滤匹配的扩展名', () => {
    const config = {
      cdnDomains: [{ domain: 'https://example.com', ignorePaths: [], ignoreExtensions: ['.png', '.jpg'] }],
      refreshIndexPage: false
    };
    const urls = _buildPurgeUrls(['image.png', 'photo.jpg', 'style.css'], config);
    assert.deepEqual(urls, ['https://example.com/style.css']);
  });

  it('ignore_paths + ignore_extensions 同时生效', () => {
    const config = {
      cdnDomains: [{ domain: 'https://example.com', ignorePaths: ['vendor'], ignoreExtensions: ['.map'] }],
      refreshIndexPage: false
    };
    const urls = _buildPurgeUrls(['vendor/lib.js', 'js/app.js.map', 'js/app.js', 'index.html'], config);
    assert.deepEqual(urls, [
      'https://example.com/js/app.js',
      'https://example.com/index.html'
    ]);
  });

  // ---------- 多域名 ----------

  it('多域名为每个域名生成 URL', () => {
    const config = {
      cdnDomains: [
        { domain: 'https://example.com', ignorePaths: [], ignoreExtensions: [] },
        { domain: 'https://cdn.example.com', ignorePaths: [], ignoreExtensions: [] }
      ],
      refreshIndexPage: false
    };
    const urls = _buildPurgeUrls(['style.css'], config);
    assert.deepEqual(urls, [
      'https://example.com/style.css',
      'https://cdn.example.com/style.css'
    ]);
  });

  it('多域名 + refreshIndexPage 对每个域名都生效', () => {
    const config = {
      cdnDomains: [
        { domain: 'https://example.com', ignorePaths: [], ignoreExtensions: [] },
        { domain: 'https://cdn.example.com', ignorePaths: [], ignoreExtensions: [] }
      ],
      refreshIndexPage: true
    };
    const urls = _buildPurgeUrls(['index.html', 'about/index.html'], config);
    assert.deepEqual(urls, [
      'https://example.com/',
      'https://example.com/about/',
      'https://cdn.example.com/',
      'https://cdn.example.com/about/'
    ]);
  });

  // ---------- 边界情况 ----------

  it('空文件列表返回空数组', () => {
    const urls = _buildPurgeUrls([], domain());
    assert.deepEqual(urls, []);
  });

  it('所有文件都被 ignore_paths 过滤时返回空数组', () => {
    const config = {
      cdnDomains: [{ domain: 'https://example.com', ignorePaths: ['css', 'js'], ignoreExtensions: [] }],
      refreshIndexPage: false
    };
    const urls = _buildPurgeUrls(['css/style.css', 'js/app.js'], config);
    assert.deepEqual(urls, []);
  });

  it('所有文件都被 ignore_extensions 过滤时返回空数组', () => {
    const config = {
      cdnDomains: [{ domain: 'https://example.com', ignorePaths: [], ignoreExtensions: ['.css', '.js'] }],
      refreshIndexPage: false
    };
    const urls = _buildPurgeUrls(['style.css', 'app.js'], config);
    assert.deepEqual(urls, []);
  });
});

// ============================================================
// D6: 路径穿越检查测试
// ============================================================

describe('path traversal protection', () => {

  it('正常路径生成正常 key', () => {
    const baseDir = '/tmp/test-hexo/public';
    const filePath = '/tmp/test-hexo/public/css/style.css';
    const key = path.relative(baseDir, filePath).replace(/\\/g, '/');
    assert.equal(key, 'css/style.css');
    assert.ok(!key.startsWith('..'));
  });

  it('越界路径以 .. 开头', () => {
    const baseDir = '/tmp/test-hexo/public';
    const filePath = '/tmp/test-hexo/secret.txt';
    const key = path.relative(baseDir, filePath).replace(/\\/g, '/');
    assert.ok(key.startsWith('..'));
  });

  it('完全不同的路径产生越界 key', () => {
    const baseDir = '/tmp/test-hexo/public';
    const filePath = '/etc/passwd';
    const key = path.relative(baseDir, filePath).replace(/\\/g, '/');
    assert.ok(key.startsWith('..') || path.isAbsolute(key));
  });
});

// ============================================================
// D8: 配置校验边界加固
// ============================================================

describe('validateConfig - 边界加固', () => {

  it('cdn_domains 非数组时返回 null 而不是抛异常', () => {
    const hexo = makeHexo({ ...VALID_CONFIG, cdn_domains: 'https://example.com' });
    assert.equal(_validateConfig(hexo), null);
  });

  it('cdn_domains 元素非对象时返回 null', () => {
    const hexo = makeHexo({ ...VALID_CONFIG, cdn_domains: ['https://example.com'] });
    assert.equal(_validateConfig(hexo), null);
  });

  it('ignore_paths 元素非字符串时返回 null', () => {
    const hexo = makeHexo({
      ...VALID_CONFIG,
      cdn_domains: [{ domain: 'https://example.com', ignore_paths: [123] }]
    });
    assert.equal(_validateConfig(hexo), null);
  });

  it('concurrency 非数字时返回 null', () => {
    const hexo = makeHexo({ ...VALID_CONFIG, concurrency: 'abc' });
    assert.equal(_validateConfig(hexo), null);
  });

  it('必填项非字符串时返回 null', () => {
    const hexo = makeHexo({ ...VALID_CONFIG, bucket: 123 });
    assert.equal(_validateConfig(hexo), null);
  });

  it('带端口和尾斜杠的域名合法', () => {
    const result = _validateConfig(makeHexo({
      ...VALID_CONFIG,
      cdn_domains: [{ domain: 'https://example.com:8080/' }]
    }));
    assert.notEqual(result, null);
    assert.equal(result.cdnDomains[0].domain, 'https://example.com:8080/');
  });
});

// ============================================================
// D9: getFiles 忽略符号链接
// ============================================================

describe('getFiles - 符号链接', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = createTempDir();
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('跳过指向目录外的链接和循环链接', async () => {
    createFile(tmpDir, 'real.txt', 'x');
    createFile(tmpDir, 'sub/nested.txt', 'y');
    fs.symlinkSync(path.join(tmpDir, 'real.txt'), path.join(tmpDir, 'link.txt'));
    fs.symlinkSync(tmpDir, path.join(tmpDir, 'loop'));

    const files = await _getFiles(tmpDir);
    assert.equal(files.length, 2);
    assert.ok(files.some(f => f.endsWith('real.txt')));
    assert.ok(files.some(f => f.endsWith('nested.txt')));
  });
});

// ============================================================
// D10: 重试与 URL 编码
// ============================================================

describe('withRetry - 区分可重试错误', () => {
  it('4xx 错误立即失败，不重试', async () => {
    let attempts = 0;
    await assert.rejects(
      () => _withRetry(async () => {
        attempts++;
        throw Object.assign(new Error('bad request'), { statusCode: 400 });
      }, { retries: 3, factor: 1, minTimeout: 1 }),
      /bad request/
    );
    assert.equal(attempts, 1);
  });

  it('429 错误仍然重试', async () => {
    let attempts = 0;
    const result = await _withRetry(async () => {
      attempts++;
      if (attempts === 1) throw Object.assign(new Error('rate limited'), { statusCode: 429 });
      return 'ok';
    }, { retries: 2, factor: 1, minTimeout: 1 });
    assert.equal(result, 'ok');
    assert.equal(attempts, 2);
  });
});

describe('buildPurgeUrls - 特殊字符编码', () => {
  it('文件名中的 # ? % 被正确编码', () => {
    const config = {
      cdnDomains: [{ domain: 'https://example.com', ignorePaths: [], ignoreExtensions: [] }],
      refreshIndexPage: false
    };
    const urls = _buildPurgeUrls(['a#b.html', 'a?b=c.html', '100%.txt'], config);
    assert.deepEqual(urls, [
      'https://example.com/a%23b.html',
      'https://example.com/a%3Fb%3Dc.html',
      'https://example.com/100%25.txt'
    ]);
  });
});

// ============================================================
// D11: 远程 MD5 比对与主流程保护
// ============================================================

describe('getRemoteMd5', () => {
  it('优先使用自定义元数据', () => {
    const md5 = 'a'.repeat(32);
    assert.equal(_getRemoteMd5({ ETag: `"${'b'.repeat(32)}"`, headers: { 'x-cos-meta-md5': md5 } }), md5);
  });

  it('老对象回退到简单上传的 ETag', () => {
    const md5 = 'a'.repeat(32);
    assert.equal(_getRemoteMd5({ ETag: `"${md5}"` }), md5);
  });

  it('分片上传 ETag 不作为 MD5', () => {
    assert.equal(_getRemoteMd5({ ETag: '"abc-2"' }), undefined);
  });
});

describe('main - 安全与去重', () => {
  let tmpDir;
  let baseConfig;

  beforeEach(() => {
    tmpDir = createTempDir();
    baseConfig = {
      bucket: 'test-123',
      region: 'ap-guangzhou',
      concurrency: 2,
      cache_type: 'cdn',
      cdnDomains: [],
      refreshIndexPage: false,
      removeRemoteFiles: false,
      enableLog: false,
      uploadDir: tmpDir
    };
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('本地目录为空时拒绝清理远程文件', async () => {
    const cos = {
      getBucket: async () => { throw new Error('不应列出远程文件'); },
      deleteMultipleObject: async () => { throw new Error('不应删除'); }
    };
    await assert.rejects(
      () => _main({ ...baseConfig, removeRemoteFiles: true }, { cos }),
      /本地上传目录为空/
    );
  });

  it('元数据 MD5 一致则跳过上传', async () => {
    createFile(tmpDir, 'index.html', 'hello');
    const md5 = crypto.createHash('md5').update('hello').digest('hex');
    let uploaded = false;
    const cos = {
      headObject: async () => ({ ETag: '"multipart-3"', headers: { 'x-cos-meta-md5': md5 } }),
      putObject: async () => { uploaded = true; }
    };
    await _main(baseConfig, { cos });
    assert.equal(uploaded, false);
  });

  it('分片 ETag 不一致时上传并写入 MD5 元数据', async () => {
    createFile(tmpDir, 'index.html', 'hello');
    const md5 = crypto.createHash('md5').update('hello').digest('hex');
    let uploadedParams;
    const cos = {
      headObject: async () => ({ ETag: '"multipart-3"' }),
      putObject: async (params) => {
        uploadedParams = params;
        await new Promise((resolve, reject) => {
          params.Body.on('data', () => {});
          params.Body.on('end', resolve);
          params.Body.on('error', reject);
        });
      }
    };
    await _main(baseConfig, { cos });
    assert.equal(uploadedParams.Key, 'index.html');
    assert.equal(uploadedParams.Headers['x-cos-meta-md5'], md5);
  });
});

describe('部署入口错误传播', () => {
  it('配置校验失败时向 Hexo 抛出错误', async () => {
    await assert.rejects(
      () => deployer.call({ config: { deploy: {} }, base_dir: '/tmp/test-hexo' }),
      /部署配置校验失败/
    );
  });
});

// ============================================================
// D12: EdgeOne Zone 匹配与刷新
// ============================================================

describe('EdgeOne 站点匹配', () => {
  const zones = [
    { ZoneId: 'zone-root', ZoneName: 'example.com' },
    { ZoneId: 'zone-www', ZoneName: 'www.example.com' },
    { ZoneId: 'zone-other', ZoneName: 'notexample.com' }
  ];

  it('精确/子域匹配，避免后缀误配', () => {
    assert.equal(_isSameOrSubdomain('example.com', 'example.com'), true);
    assert.equal(_isSameOrSubdomain('a.b.example.com', 'example.com'), true);
    assert.equal(_isSameOrSubdomain('notexample.com', 'example.com'), false);
    assert.equal(_isSameOrSubdomain('example.com.cn', 'example.com'), false);
  });

  it('匹配最长站点名', () => {
    assert.equal(_findEdgeOneZone(zones, 'www.example.com').ZoneId, 'zone-www');
    assert.equal(_findEdgeOneZone(zones, 'blog.example.com').ZoneId, 'zone-root');
    assert.equal(_findEdgeOneZone(zones, 'unknown.org'), undefined);
  });
});

const makeEdgeOne = ({ zones, dailyAvailable = 10000, fail = false } = {}) => {
  const calls = [];
  const client = {
    calls,
    async request(action, params) {
      calls.push({ action, params });
      if (action === 'DescribeZones') {
        const offset = params.Offset || 0;
        const limit = params.Limit || 100;
        return { Zones: zones.slice(offset, offset + limit), TotalCount: zones.length };
      }
      if (action === 'DescribeContentQuota') {
        return {
          PurgeQuota: [
            { Type: 'purge_url', Batch: 1000, Daily: 10000, DailyAvailable: dailyAvailable },
            { Type: 'purge_host', Batch: 1000, Daily: 1000, DailyAvailable: 1000 }
          ]
        };
      }
      if (action === 'CreatePurgeTask') {
        if (fail) throw Object.assign(new Error('purge failed'), { statusCode: 400 });
        return { TaskId: 'task-1' };
      }
      throw new Error(`unexpected action: ${action}`);
    }
  };
  return client;
};

const EDGEONE_CONFIG = { enableLog: false };

describe('purgeEdgeOneCache', () => {
  const zones = [
    { ZoneId: 'zone-root', ZoneName: 'example.com' },
    { ZoneId: 'zone-other', ZoneName: 'notexample.com' }
  ];

  it('不同站点的 URL 提交到各自 ZoneId', async () => {
    const client = makeEdgeOne({ zones });
    const urls = ['https://www.example.com/a.html', 'https://notexample.com/b.html'];
    const count = await _purgeEdgeOneCache(client, EDGEONE_CONFIG, urls);
    assert.equal(count, 2);
    const tasks = client.calls.filter(c => c.action === 'CreatePurgeTask');
    assert.equal(tasks.length, 2);
    assert.equal(tasks[0].params.ZoneId, 'zone-root');
    assert.deepEqual(tasks[0].params.Targets, ['https://www.example.com/a.html']);
    assert.equal(tasks[1].params.ZoneId, 'zone-other');
    assert.deepEqual(tasks[1].params.Targets, ['https://notexample.com/b.html']);
  });

  it('站点超过单页上限时拉取全部分页', async () => {
    const manyZones = Array.from({ length: 101 }, (_, i) => ({
      ZoneId: `zone-${i}`,
      ZoneName: `site${i}.example.com`
    }));
    const client = makeEdgeOne({ zones: manyZones });
    await _purgeEdgeOneCache(client, EDGEONE_CONFIG, ['https://site100.example.com/a.html']);
    const zoneCalls = client.calls.filter(c => c.action === 'DescribeZones');
    assert.equal(zoneCalls.length, 2);
    assert.equal(zoneCalls[1].params.Offset, 100);
    const task = client.calls.find(c => c.action === 'CreatePurgeTask');
    assert.equal(task.params.ZoneId, 'zone-100');
  });

  it('URL 数超过剩余配额时回退为 Hostname 刷新', async () => {
    const client = makeEdgeOne({ zones, dailyAvailable: 0 });
    const urls = ['https://www.example.com/a.html', 'https://www.example.com/b.html'];
    const count = await _purgeEdgeOneCache(client, EDGEONE_CONFIG, urls);
    assert.equal(count, 1);
    const task = client.calls.find(c => c.action === 'CreatePurgeTask');
    assert.equal(task.params.Type, 'purge_host');
    assert.equal(task.params.Method, 'invalidate');
    assert.deepEqual(task.params.Targets, ['www.example.com']);
  });

  it('刷新任务失败时抛出错误，不再静默成功', async () => {
    const client = makeEdgeOne({ zones, fail: true });
    await assert.rejects(
      () => _purgeEdgeOneCache(client, EDGEONE_CONFIG, ['https://www.example.com/a.html']),
      /EdgeOne 缓存刷新未完成/
    );
  });
});
