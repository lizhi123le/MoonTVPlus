/**
 * 回归测试：管理/认证接口必须同源 + 响应解析容错。
 *
 * 背景：管理面板曾出现两种误导性报错——
 *  1) `Failed to fetch`：多域名随机化把 /api/admin/config 打到了不可达域名
 *  2) `Unexpected token '<', "<!DOCTYPE "...`：该域名返回 HTML（未部署 / 302 到 /warning / 静态站兜底）
 * 这里锁住修复后的行为，避免以后回退。
 */
import {
  getApiUrl,
  isHtmlResponse,
  isSameOriginApiPath,
  readErrorDetail,
  readJsonResponse,
} from '@/lib/utils';

const setProxyDomains = (domains: string[]) => {
  (window as any).RUNTIME_CONFIG = { PROXY_DOMAINS: domains };
};

describe('isSameOriginApiPath', () => {
  it.each([
    '/api/admin/config',
    '/api/admin/source',
    '/api/admin/tvbox-bridge',
    '/api/login',
    '/api/logout',
    '/api/auth/refresh',
    '/api/register',
  ])('把 %s 判定为必须同源', (path) => {
    expect(isSameOriginApiPath(path)).toBe(true);
  });

  it.each(['/api/search', '/api/playrecords', '/api/image-proxy', '/'])(
    '不影响普通接口 %s',
    (path) => {
      expect(isSameOriginApiPath(path)).toBe(false);
    }
  );

  it('空路径与前后都不带斜杠的写法都能处理', () => {
    expect(isSameOriginApiPath('')).toBe(false);
    expect(isSameOriginApiPath('api/admin/config')).toBe(true);
  });
});

describe('getApiUrl', () => {
  afterEach(() => {
    delete (window as any).RUNTIME_CONFIG;
  });

  it('配置了多域名时，管理接口仍返回原始同源路径', () => {
    setProxyDomains(['https://cdn-a.example.com', 'https://cdn-b.example.com']);
    expect(getApiUrl('/api/admin/config')).toBe('/api/admin/config');
    expect(getApiUrl('/api/admin/source')).toBe('/api/admin/source');
    expect(getApiUrl('/api/login')).toBe('/api/login');
    expect(getApiUrl('/api/auth/refresh')).toBe('/api/auth/refresh');
  });

  it('配置了多域名时，播放/图片类接口仍走随机域名', () => {
    setProxyDomains(['https://cdn-a.example.com']);
    expect(getApiUrl('/api/image-proxy')).toBe(
      'https://cdn-a.example.com/api/image-proxy'
    );
  });

  it('未配置多域名时行为不变', () => {
    setProxyDomains([]);
    expect(getApiUrl('/api/admin/config')).toBe('/api/admin/config');
    expect(getApiUrl('/api/image-proxy')).toBe('/api/image-proxy');
  });

  it('绝对 URL 原样返回', () => {
    setProxyDomains(['https://cdn-a.example.com']);
    expect(getApiUrl('https://other.example.com/api/admin/config')).toBe(
      'https://other.example.com/api/admin/config'
    );
  });
});

describe('isHtmlResponse / readErrorDetail / readJsonResponse', () => {
  /**
   * jsdom 测试环境没有全局 Response，这里用最小替身：
   * 被测函数只用到 headers.get('content-type') / status / statusText / url / text()。
   */
  const makeResponse = (
    body: string,
    {
      status = 200,
      contentType = 'text/plain',
      statusText = '',
      url = '',
    }: { status?: number; contentType?: string; statusText?: string; url?: string } = {}
  ) =>
    ({
      status,
      statusText,
      url,
      headers: {
        get: (name: string) =>
          name.toLowerCase() === 'content-type' ? contentType : null,
      },
      text: async () => body,
    }) as unknown as Response;

  const htmlResponse = (status = 200) =>
    makeResponse('<!DOCTYPE html><html><body>首页</body></html>', {
      status,
      contentType: 'text/html; charset=utf-8',
    });

  const jsonResponse = (body: unknown, status = 200) =>
    makeResponse(JSON.stringify(body), {
      status,
      contentType: 'application/json',
    });

  it('识别 HTML 响应', () => {
    expect(isHtmlResponse(htmlResponse())).toBe(true);
    expect(isHtmlResponse(jsonResponse({ ok: true }))).toBe(false);
  });

  it('readJsonResponse 对 HTML 给出「域名/部署异常」提示，而不是 JSON 语法错误', async () => {
    await expect(
      readJsonResponse(htmlResponse(), 'GET /api/admin/config')
    ).rejects.toThrow(/接口返回 HTML（域名\/部署异常）/);
  });

  it('readJsonResponse 正常解析 JSON', async () => {
    await expect(
      readJsonResponse(jsonResponse({ Config: { a: 1 } }), 'GET /api/admin/config')
    ).resolves.toEqual({ Config: { a: 1 } });
  });

  it('readErrorDetail 兼容 JSON / 纯文本 / HTML 三种失败响应', async () => {
    await expect(
      readErrorDetail(jsonResponse({ error: '你是管理员吗你就访问？' }, 401), 'x')
    ).resolves.toBe('你是管理员吗你就访问？');

    await expect(
      readErrorDetail(makeResponse('Unauthorized', { status: 401 }), 'x')
    ).resolves.toBe('Unauthorized');

    await expect(readErrorDetail(htmlResponse(502), 'x')).resolves.toMatch(
      /接口返回 HTML（域名\/部署异常）/
    );
  });

  it('识别 Cloudflare WAF 拦截页并给出针对性提示', async () => {
    const cfBlock = makeResponse(
      '<!DOCTYPE html><html><head><title>Attention Required! | Cloudflare</title></head><body>Cloudflare Ray ID: 8f2c1d</body></html>',
      { status: 403, contentType: 'text/html; charset=UTF-8' }
    );
    await expect(
      readJsonResponse(cfBlock, 'GET /api/admin/config')
    ).rejects.toThrow(/请求被 Cloudflare 防火墙拦截（WAF）/);
  });
});
