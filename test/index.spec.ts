import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { handleFetch, handleRequest } from '../src/index'
import { loadEnv } from '../src/env'
import { mockFetch, surfaceDecisionsResponse, testEnv } from './helpers'
import { findSurfaceDecisionsCall, parseSurfaceDecisionsBody } from './surfaceDecisionsBody'

vi.mock('../src/env', () => ({
    loadEnv: vi.fn().mockResolvedValue({
        ORIGIN_URL: 'https://origin.example',
        SURFACE_SLUG: 'web',
        AUTHENTICATED_USER_JWT_COOKIE_NAME: 'jwt-cookie',
        ANONYMOUS_SESSION_COOKIE_NAME: 'anon-session',
        INJECT_SCRIPT_URL: 'https://example.com/web-components-latest.js',
        MONETIZATION_OS_HOST: 'https://api.monetizationos.com',
        MONETIZATION_OS_ENDPOINTS_PREFIX: '/mos-endpoints/',
        MONETIZATION_OS_NAMESPACES_PREFIX: '/mos-namespaces/',
        MONETIZATION_OS_SECRET_KEY: 'sk_test_123_key.payload',
        SURFACE_DECISIONS_IGNORE_PATHS: '',
        SURFACE_DECISIONS_COOKIES: '',
        NEXT_GEN_WAF_CORP: 'test-corp',
        NEXT_GEN_WAF_WORKSPACE: 'test-workspace',
    }),
}))

describe('MonetizationOS Proxy', () => {
    afterEach(() => {
        vi.unstubAllGlobals()
        vi.clearAllMocks()
    })

    it('proxies GET JSON requests', async () => {
        mockFetch({
            path: '/hello/world?x=1&y=two',
            responseBody: { success: true },
        })

        const req = new Request('https://test.example/hello/world?x=1&y=two')
        const res = await handleRequest({ request: req } as FetchEvent)
        expect(res.status).toBe(200)
        const response = await res.json()
        expect((response as { success: boolean }).success).toBe(true)
    })

    it('proxies POST requests with body', async () => {
        mockFetch({ responseBody: { success: true } })

        const req = new Request('https://test.example/api/submit', {
            method: 'POST',
            headers: { 'content-type': 'text/plain' },
            body: 'payload-123',
        })
        const res = await handleRequest({ request: req } as FetchEvent)
        expect(res.status).toBe(200)
        const json = await res.json()
        expect((json as { success: boolean }).success).toBe(true)
    })

    it('sends the viewer host and protocol to the origin backend', async () => {
        const fetchMock = mockFetch()

        const req = new Request('https://test.example/index.html', { headers: { Forwarded: 'host=spoofed.example' } })
        await handleRequest({ request: req } as FetchEvent)

        const call = fetchMock.mock.calls.find(([urlOrReq]) => {
            const url = urlOrReq instanceof Request ? urlOrReq.url : String(urlOrReq)
            return url.startsWith('https://origin.example')
        })
        expect(call![1]).toEqual({ backend: 'origin' })
        const headers = (call![0] as Request).headers
        expect(headers.get('X-Forwarded-Host')).toBe('test.example')
        expect(headers.get('X-Forwarded-Proto')).toBe('https')
        expect(headers.get('Forwarded')).toBeNull()
    })

    it('proxies mos API requests', async () => {
        mockFetch()

        const req = new Request('https://test.example/mos-endpoints/custom-endpoint', {
            method: 'GET',
            headers: { 'content-type': 'text/plain' },
        })
        const res = await handleRequest({ request: req } as FetchEvent)
        expect(res.status).toBe(200)
        expect(await res.text()).toBe('response')
    })

    it('proxies app endpoint requests under MONETIZATION_OS_NAMESPACES_PREFIX to the app namespace', async () => {
        vi.mocked(loadEnv).mockResolvedValueOnce({ ...testEnv, MONETIZATION_OS_NAMESPACES_PREFIX: '/apps/' })
        const fetchMock = mockFetch()

        const req = new Request('https://test.example/apps/my-app/endpoints/custom-endpoint')
        const res = await handleRequest({ request: req } as FetchEvent)
        expect(await res.text()).toBe('response')

        const [request, options] = fetchMock.mock.calls[0]!
        expect(new URL((request as Request).url).pathname).toBe('/api/v1/envs/test_123/namespaces/my-app/endpoints/custom-endpoint')
        expect(options).toEqual({ backend: 'monetization_api', fastly: { decompressGzip: true } })
    })

    it('sends the public key and Fastly client metadata to custom endpoints', async () => {
        const fetchMock = mockFetch()

        const req = new Request('https://test.example/mos-endpoints/custom-endpoint', {
            headers: { Cookie: `${testEnv.ANONYMOUS_SESSION_COOKIE_NAME}=the-session` },
        })
        await handleRequest({ request: req, client: { address: '203.0.113.10' } } as unknown as FetchEvent)

        const call = fetchMock.mock.calls.find(([urlOrReq]) => {
            const url = urlOrReq instanceof Request ? urlOrReq.url : String(urlOrReq)
            return url.includes('/endpoints/custom-endpoint')
        })
        const headers = (call![0] as Request).headers
        expect(headers.get('x-mos-key')).toBe(`PublicBearer ${testEnv.MONETIZATION_OS_SECRET_KEY}`)
        expect(JSON.parse(headers.get('x-mos-endpoint-request-context')!)).toMatchObject({
            identity: { anonymousIdentifier: 'the-session' },
            clientMetadata: { fastly: { client: { address: '203.0.113.10' } } },
        })
    })

    it('forwards POST /mos-api/offer-redemptions to the MonetizationOS API', async () => {
        const fetchMock = mockFetch()

        const req = new Request('https://test.example/mos-api/offer-redemptions', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                Cookie: `${testEnv.ANONYMOUS_SESSION_COOKIE_NAME}=the-session`,
                Referer: 'https://test.example/article/tombstone',
            },
            body: JSON.stringify({ offerToken: 'offer.abc' }),
        })
        const res = await handleRequest({ request: req } as FetchEvent)
        expect(res.status).toBe(200)
        expect(await res.json()).toEqual({ success: true })

        const offerRedemptionCall = fetchMock.mock.calls.find(([urlOrReq]) => {
            const url = urlOrReq instanceof Request ? urlOrReq.url : String(urlOrReq)
            return url.includes('/api/v1/offer-redemptions')
        })
        expect(offerRedemptionCall).toBeDefined()

        const request = offerRedemptionCall![0]
        expect(request).toBeInstanceOf(Request)
        const body = (await (request as Request).clone().json()) as Record<string, unknown>
        expect(body).toMatchObject({
            offerToken: 'offer.abc',
            identity: { anonymousIdentifier: 'the-session' },
            http: {
                url: 'https://test.example/mos-api/offer-redemptions',
                referer: 'https://test.example/article/tombstone',
            },
        })
        expect(body.fastly).toBeDefined()
        expect((request as Request).headers.get('Authorization')).toBe(`PublicBearer ${testEnv.MONETIZATION_OS_SECRET_KEY}`)

        const originCalled = fetchMock.mock.calls.some(([urlOrReq]) => {
            const url = urlOrReq instanceof Request ? urlOrReq.url : String(urlOrReq)
            return url.startsWith('https://origin.example')
        })
        expect(originCalled).toBe(false)
    })

    it('does not intercept non-matching /mos-api paths', async () => {
        mockFetch({ responseBody: { denied: true } })

        const req = new Request('https://test.example/mos-api/offer-redemption', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ offerToken: 'offer.abc' }),
        })
        const res = await handleRequest({ request: req } as FetchEvent)
        expect(res.status).toBe(200)
        expect(await res.json()).toEqual({ denied: true })
    })

    it('logs an uncaught error before rethrowing it', async () => {
        const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
        vi.mocked(loadEnv).mockRejectedValueOnce(new Error('config store unavailable'))

        await expect(handleFetch({ request: new Request('https://test.example/') } as FetchEvent)).rejects.toThrow(
            'config store unavailable',
        )

        expect(consoleError).toHaveBeenCalledWith(
            'Unhandled error in request handler:',
            expect.stringContaining('config store unavailable'),
        )
        consoleError.mockRestore()
    })

    it('asks the MonetizationOS API for gzip and has Fastly decode it', async () => {
        const fetchMock = mockFetch()

        await handleRequest({ request: new Request('https://test.example/index.html') } as FetchEvent)
        await handleRequest({
            request: new Request('https://test.example/mos-api/offer-redemptions', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'Accept-Encoding': 'br' },
                body: JSON.stringify({ offerToken: 'offer.abc' }),
            }),
        } as FetchEvent)
        await handleRequest({ request: new Request('https://test.example/mos-endpoints/custom-endpoint') } as FetchEvent)

        const apiCalls = fetchMock.mock.calls.filter(([request]) => (request as Request).url.startsWith(testEnv.MONETIZATION_OS_HOST))
        expect(apiCalls.map(([request]) => new URL((request as Request).url).pathname)).toEqual([
            '/api/v1/surface-decisions',
            '/api/v1/offer-redemptions',
            '/api/v1/envs/test_123/endpoints/custom-endpoint',
        ])
        for (const [request, options] of apiCalls) {
            expect((request as Request).headers.get('Accept-Encoding')).toBe('gzip')
            expect(options).toEqual({ backend: 'monetization_api', fastly: { decompressGzip: true } })
        }
    })

    it('relays API responses with the compress hint, whatever the viewer accepts', async () => {
        const fetchMock = vi.fn().mockResolvedValue(
            new Response('{"ok":true}', { headers: { 'Content-Type': 'application/json' } }),
        )
        vi.stubGlobal('fetch', fetchMock)

        const res = await handleRequest({
            request: new Request('https://test.example/mos-endpoints/custom-endpoint', {
                headers: { 'Accept-Encoding': 'gzip, br' },
            }),
        } as FetchEvent)

        const [request, options] = fetchMock.mock.calls[0]!
        expect((request as Request).headers.get('Accept-Encoding')).toBe('gzip')
        expect(options).toEqual({ backend: 'monetization_api', fastly: { decompressGzip: true } })
        expect(res.headers.get('x-compress-hint')).toBe('on')
        expect(await res.json()).toEqual({ ok: true })
    })

    it('fetch surface decisions for HTML responses', async () => {
        mockFetch()

        const req = new Request('https://test.example/index.html')
        const res = await handleRequest({ request: req } as FetchEvent)
        expect(res.status).toBe(200)
    })

    it('sends Fastly client metadata and WAF signals in surface decisions payload', async () => {
        const fetchMock = mockFetch({ path: '/index.html?test=123&test1=456' })

        const req = new Request('https://test.example/index.html?test=123&test1=456', {
            headers: {
                'User-Agent': 'FastlyUnit/1.0',
                'X-Fastly-Test': 'abc123',
            },
        })
        await handleRequest({
            request: req,
            client: {
                requestId: 'req-123',
                address: '203.0.113.10',
                geo: {
                    country_code: 'US',
                    city: 'San Francisco',
                    as_number: 54113,
                },
                tlsJA3MD5: 'ja3',
                tlsJA4: 'ja4',
                h2Fingerprint: 'h2',
                ohFingerprint: 'oh',
                tlsCipherOpensslName: 'TLS_AES_128_GCM_SHA256',
                tlsProtocol: 'TLSv1.3',
                tlsClientCertificate: new ArrayBuffer(12),
                tlsClientHello: new ArrayBuffer(34),
            },
        } as unknown as FetchEvent)

        const body = await parseSurfaceDecisionsBody(findSurfaceDecisionsCall(fetchMock)!)
        expect((body.resource as { id: string }).id).toBe('/index.html')
        expect(body.http).toEqual({
            url: 'https://test.example/index.html?test=123&test1=456',
            userAgent: 'FastlyUnit/1.0',
            clientIP: '203.0.113.10',
            proxyOrigin: { status: 200 },
        })
        expect(body.fastly).toMatchObject({
            client: expect.objectContaining({
                requestId: 'req-123',
                address: '203.0.113.10',
                geo: expect.objectContaining({
                    country_code: 'US',
                    city: 'San Francisco',
                    as_number: 54113,
                }),
                tlsJA3MD5: 'ja3',
                tlsJA4: 'ja4',
                h2Fingerprint: 'h2',
                ohFingerprint: 'oh',
                tlsCipherOpensslName: 'TLS_AES_128_GCM_SHA256',
                tlsProtocol: 'TLSv1.3',
                tlsClientCertificate: { byteLength: 12 },
                tlsClientHello: { byteLength: 34 },
            }),
            botManagement: {
                wafResponse: 200,
                redirectUrl: null,
                tags: ['VERIFIEDBOT.AICRAWLER'],
                verdict: 'allow',
                decisionMs: 3,
            },
        })
    })

    it('omits http.clientIP when Fastly reports no client address', async () => {
        const fetchMock = mockFetch()

        const req = new Request('https://test.example/index.html')
        await handleRequest({ request: req } as FetchEvent)

        const body = await parseSurfaceDecisionsBody(findSurfaceDecisionsCall(fetchMock)!)
        expect(body.http).not.toHaveProperty('clientIP')
    })

    it('sends the Fastly client address as http.clientIP to authenticated mos-api routes', async () => {
        const fetchMock = mockFetch()

        const req = new Request('https://test.example/mos-api/offer-redemptions', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ offerToken: 'offer.abc' }),
        })
        await handleRequest({ request: req, client: { address: '203.0.113.10' } } as unknown as FetchEvent)

        const call = fetchMock.mock.calls.find(([urlOrReq]) => {
            const url = urlOrReq instanceof Request ? urlOrReq.url : String(urlOrReq)
            return url.includes('/api/v1/offer-redemptions')
        })
        const body = (await (call![0] as Request).clone().json()) as { http: Record<string, unknown> }
        expect(body.http.clientIP).toBe('203.0.113.10')
    })

    it('sends raw URL in http.url in surface decisions payload', async () => {
        const fetchMock = mockFetch({ path: '/index.html?test=123&test1=456' })

        const req = new Request('https://test.example/index.html?test=123&test1=456')
        await handleRequest({ request: req } as FetchEvent)

        const surfaceDecisionsCall = findSurfaceDecisionsCall(fetchMock)
        const body = await parseSurfaceDecisionsBody(surfaceDecisionsCall!)
        expect((body.resource as { id: string }).id).toBe('/index.html')
        expect(body.http).toMatchObject({ url: 'https://test.example/index.html?test=123&test1=456' })
    })

    it('sends User-Agent header in http.userAgent in surface decisions payload', async () => {
        const fetchMock = mockFetch()

        const req = new Request('https://test.example/index.html', {
            headers: { 'User-Agent': 'TestBrowser/1.0' },
        })
        await handleRequest({ request: req } as FetchEvent)

        const surfaceDecisionsCall = findSurfaceDecisionsCall(fetchMock)
        const body = await parseSurfaceDecisionsBody(surfaceDecisionsCall!)
        expect(body.http).toMatchObject({ userAgent: 'TestBrowser/1.0' })
    })

    it('sends origin status code in http.proxyOrigin.status in surface decisions payload', async () => {
        const fetchMock = mockFetch({
            status: 404,
            responseBody: '<html><body>Not Found</body></html>',
        })

        const req = new Request('https://test.example/index.html')
        await handleRequest({ request: req } as FetchEvent)

        const surfaceDecisionsCall = findSurfaceDecisionsCall(fetchMock)
        const body = await parseSurfaceDecisionsBody(surfaceDecisionsCall!)
        expect(body.http).toMatchObject({ proxyOrigin: { status: 404 } })
    })

    it('prefers request JWT over anonymous cookie in surface decisions identity', async () => {
        const fetchMock = mockFetch()

        const req = new Request('https://test.example/index.html', {
            headers: { Cookie: 'anon-session=request-id; jwt-cookie=request-jwt;' },
        })
        await handleRequest({ request: req } as FetchEvent)

        const surfaceDecisionsCall = findSurfaceDecisionsCall(fetchMock)
        expect(surfaceDecisionsCall).toBeDefined()
        if (!surfaceDecisionsCall) throw new Error('surface decisions call was not made')

        const body = await parseSurfaceDecisionsBody(surfaceDecisionsCall)
        expect(body.identity).toMatchObject({ userJwt: 'request-jwt' })
    })

    it('preserves 404 origin HTTP status code for HTML responses', async () => {
        mockFetch({
            path: '/missing-page.html',
            status: 404,
            responseBody: '<html><body>Not Found</body></html>',
        })

        const req = new Request('https://test.example/missing-page.html')
        const res = await handleRequest({ request: req } as FetchEvent)
        expect(res.status).toBe(404)
    })

    it('does not duplicate anonymous cookie if origin already sets it', async () => {
        const originSetCookieValue = `${testEnv.ANONYMOUS_SESSION_COOKIE_NAME}=test`
        mockFetch({ responseHeaders: { 'Set-Cookie': originSetCookieValue } })

        const req = new Request('https://test.example/index.html')
        const res = await handleRequest({ request: req } as FetchEvent)
        const setCookies: string[] = []
        res.headers.forEach((value, key) => {
            if (key.toLowerCase() === 'set-cookie') setCookies.push(value)
        })
        expect(setCookies.length).toBe(1)
        expect(setCookies[0]).toBe(originSetCookieValue)
    })

    it('rewrites origin header links', async () => {
        mockFetch({ responseHeaders: { Location: 'https://origin.example/redirect' } })

        const req = new Request('https://test.example/index.html')
        const res = await handleRequest({ request: req } as FetchEvent)
        expect(res.status).toBe(200)
        res.headers.forEach((value, name) => {
            if (name.toLowerCase() === 'location') {
                expect(value).toBe('https://test.example/redirect')
            }
        })
    })

    it.each([
        {
            name: 'absolute https links',
            body: '<body><a href="https://origin.example/a">A</a></body>',
            includes: ['https://test.example/a'],
            excludes: ['https://origin.example/a'],
        },
        {
            name: 'absolute http links',
            body: '<body><img src="http://origin.example/img.png"></body>',
            includes: ['https://test.example/img.png'],
            excludes: ['http://origin.example/img.png'],
        },
        {
            name: 'protocol-relative links',
            body: '<body><link rel="stylesheet" href="//origin.example/styles.css"></body>',
            includes: ['https://test.example/styles.css'],
            excludes: ['//origin.example/styles.css'],
        },
        {
            name: 'multiple occurrences and other domains untouched',
            body: `<body>
                <a href="https://origin.example/x">X</a>
                <a href="//origin.example/x2">X2</a>
                <a href="https://other.example/y">Y</a>
                </body>`,
            includes: ['https://test.example/x', 'https://test.example/x2', 'https://other.example/y'],
            excludes: ['https://origin.example/x', '//origin.example/x2'],
        },
    ])('rewrites origin body links - $name', async ({ body, includes, excludes }) => {
        mockFetch({ responseBody: body })

        const req = new Request('https://test.example/index.html')
        const res = await handleRequest({ request: req } as FetchEvent)
        expect(res.status).toBe(200)
        const text = await res.text()
        includes.forEach((s) => expect(text).toContain(s))
        excludes.forEach((s) => expect(text).not.toContain(s))
    })

    it.each([
        {
            name: 'body string',
            http: { body: 'DENIED' },
            assert: async (res: Response) => {
                expect(res.status).toBe(200)
                expect(await res.text()).toBe('DENIED')
            },
        },
        {
            name: 'body null',
            http: { body: null },
            assert: async (res: Response) => {
                expect(res.status).toBe(200)
                expect(await res.text()).toBe('')
            },
        },
        {
            name: 'set headers + cookies + status + statusText (replace)',
            http: {
                headers: { 'Content-Type': 'text/plain', 'X-Custom': '123' },
                cookies: ['session=123; Path=/', 'delicious=cookies; Path=/'],
                status: 201,
                statusText: 'Updated',
                body: 'OK',
            },
            assert: async (res: Response) => {
                expect(res.status).toBe(201)
                expect(res.statusText).toBe('Updated')
                expect(res.headers.get('content-type')).toBe('text/plain')
                expect(res.headers.get('x-custom')).toBe('123')
                const setCookies: string[] = []
                res.headers.forEach((v, k) => {
                    if (k.toLowerCase() === 'set-cookie') setCookies.push(v)
                })
                expect(setCookies).toContain('session=123; Path=/')
                expect(setCookies).toContain('delicious=cookies; Path=/')
                expect(await res.text()).toBe('OK')
            },
        },
        {
            name: 'addHeaders (modify)',
            http: { addHeaders: [{ name: 'X-Added', value: '42' }] },
            assert: async (res: Response) => {
                expect(res.headers.get('x-added')).toBe('42')
                expect(res.headers.get('content-type')).toBe('text/html')
                expect(res.status).toBe(200)
                expect(await res.text()).toContain('<h1>Test</h1>')
            },
        },
        {
            name: 'removeHeaders (modify)',
            http: { removeHeaders: ['Content-Type'] },
            assert: async (res: Response) => {
                expect(res.headers.get('content-type')).toBeNull()
                expect(res.status).toBe(200)
                expect(await res.text()).toContain('<h1>Test</h1>')
            },
        },
        {
            name: 'addCookies (modify)',
            http: { addCookies: ['c=3; Path=/', 'd=4; Path=/'] },
            assert: async (res: Response) => {
                const setCookies: string[] = []
                res.headers.forEach((v, k) => {
                    if (k.toLowerCase() === 'set-cookie') setCookies.push(v)
                })
                expect(setCookies).toContain('c=3; Path=/')
                expect(setCookies).toContain('d=4; Path=/')
                expect(res.status).toBe(200)
                expect(await res.text()).toContain('<h1>Test</h1>')
            },
        },
        {
            name: 'status and statusText (modify)',
            http: { status: 418, statusText: "I'm a teapot" },
            assert: async (res: Response) => {
                expect(res.status).toBe(418)
                expect(res.statusText).toBe("I'm a teapot")
                expect(await res.text()).toContain('<h1>Test</h1>')
            },
        },
    ])('applies surfaceBehavior http modifications - $name', async ({ http, assert }) => {
        mockFetch({
            surfaceDecisions: {
                ...surfaceDecisionsResponse,
                surfaceBehavior: { http },
                componentsSkipped: 'body' in http && http.body !== undefined,
            },
        })

        const req = new Request('https://test.example/index.html')
        const res = await handleRequest({ request: req } as FetchEvent)
        await assert(res)
    })

    it.each([301, 302, 307])('skips surface decisions for %i redirects', async (status) => {
        const fetchMock = mockFetch({
            status,
            responseHeaders: { Location: 'https://origin.example/somewhere-else' },
        })

        const req = new Request('https://test.example/redirect-page')
        const res = await handleRequest({ request: req } as FetchEvent)
        expect(res.status).toBe(status)
        expect(res.headers.get('location')).toBe('https://test.example/somewhere-else')

        const surfaceDecisionsCalled = fetchMock.mock.calls.some(([urlOrReq]) => {
            const url = urlOrReq instanceof Request ? urlOrReq.url : String(urlOrReq)
            return url.includes('/api/v1/surface-decisions')
        })
        expect(surfaceDecisionsCalled).toBe(false)
    })

    it('skips surface decisions for ignored paths but still proxies and rewrites', async () => {
        vi.mocked(loadEnv).mockResolvedValueOnce({
            ...testEnv,
            SURFACE_DECISIONS_IGNORE_PATHS: '^/ignored/',
        })

        const fetchMock = mockFetch({
            path: '/ignored/page.html',
            responseBody: '<body><a href="https://origin.example/link">Link</a></body>',
        })

        const req = new Request('https://test.example/ignored/page.html')
        const res = await handleRequest({ request: req } as FetchEvent)
        expect(res.status).toBe(200)
        const text = await res.text()
        expect(text).toContain('https://test.example/link')
        expect(text).not.toContain('https://origin.example/link')

        const surfaceDecisionsCalled = fetchMock.mock.calls.some(([urlOrReq]) => {
            const url = urlOrReq instanceof Request ? urlOrReq.url : String(urlOrReq)
            return url.includes('/api/v1/surface-decisions')
        })
        expect(surfaceDecisionsCalled).toBe(false)
    })

    it('forwards matching cookies to surface decisions when SURFACE_DECISIONS_COOKIES is set', async () => {
        vi.mocked(loadEnv).mockResolvedValueOnce({
            ...testEnv,
            SURFACE_DECISIONS_COOKIES: '^jwt-cookie$, ^theme$',
        })
        const fetchMock = mockFetch({
            responseHeaders: { 'Set-Cookie': 'theme=from-origin; Path=/' },
        })

        const req = new Request('https://test.example/index.html', {
            headers: { Cookie: 'jwt-cookie=request-jwt; theme=old; ignored=1' },
        })
        const res = await handleRequest({ request: req } as FetchEvent)
        expect(res.status).toBe(200)

        const decisionsCall = findSurfaceDecisionsCall(fetchMock)
        expect(decisionsCall).toBeDefined()
        const body = await parseSurfaceDecisionsBody(decisionsCall!)
        expect(body.http).toMatchObject({
            cookies: {
                'jwt-cookie': 'request-jwt',
                theme: 'from-origin',
            },
        })
    })
})
