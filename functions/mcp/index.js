import { identifyProgramReadUsage, withReadUsage } from "../lib/readUsage.js";
import express from "express";
import { onRequest } from "firebase-functions/v2/https";
import { mcpAuthRouter, getOAuthProtectedResourceMetadataUrl } from "@modelcontextprotocol/sdk/server/auth/router.js";
import { requireBearerAuth } from "@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { McpOAuthProvider } from "./oauth/provider.js";
import { loginRouter } from "./oauth/login.js";
import { createMcpServer } from "./server.js";
import { REGION, MCP_COMPANY_ID, MCP_PASSPHRASE } from "./lib/db.js";

// 커스텀 도메인(clean-manager.com) 컷오버 끝나면 이 URL로 바꿀 것 — project_deployment_map 메모 참고.
const BASE_URL = new URL("https://clean-manager-60bc9.web.app");
const MCP_URL = new URL("https://clean-manager-60bc9.web.app/mcp");

const provider = new McpOAuthProvider();

const app = express();
// Cloud Functions/Firebase Hosting은 프록시(Google Frontend) 뒤에서 X-Forwarded-For를 붙여서
// 넘겨주는데, express-rate-limit(SDK 라우터가 내부적으로 씀)이 trust proxy 미설정 상태에서
// 그 헤더를 보면 스푸핑 위험을 경고하며 예외를 던진다. true(전체 체인 신뢰)는 그 반대로
// "너무 허용적"이라고 또 거부하므로, 정확히 한 홉(Google 프론트엔드)만 신뢰하도록 지정.
app.set("trust proxy", 1);

// 디버깅용 요청/응답 로깅 — SDK가 내부 에러를 상세 메시지 없이 삼키는 경우가 있어서
// 최소한 "어느 경로로 몇 번 상태코드가 나갔는지"는 항상 보이게 함.
app.use((req, res, next) => {
  const t0 = Date.now();
  res.on("finish", () => {
    console.log(`[mcp] ${req.method} ${req.path} -> ${res.statusCode} (${Date.now() - t0}ms) auth=${req.headers.authorization ? "present" : "none"}`);
  });
  next();
});

// mcpAuthRouter가 /authorize, /token, /register, /revoke, /.well-known/oauth-*
// 를 origin 루트에 통째로 깐다 (SDK 제약 — 경로 접두사로 못 묶음. firebase.json에서
// 이 경로들을 개별적으로 이 함수(mcp)로 라우팅해줘야 함).
app.use(mcpAuthRouter({
  provider,
  issuerUrl: BASE_URL,
  baseUrl: BASE_URL,
  resourceServerUrl: MCP_URL,
  resourceName: "Clean-Manager MCP",
}));

// mcpAuthRouter 밖의 수제 라우트 — 패스프레이즈 로그인 폼 (provider.authorize()가
// req를 못 받는 SDK 제약 때문에 /authorize에서 여기로 리다이렉트해서 처리)
app.use(loginRouter);

const resourceMetadataUrl = getOAuthProtectedResourceMetadataUrl(MCP_URL);

// requireBearerAuth가 verifyAccessToken 실패 사유를 응답엔 담아주지만 서버 로그엔 안 남기므로
// 여기서 감싸서 원인을 기록 (토큰 위조/만료 vs 우리 쪽 버그를 구분하기 위함).
const loggingVerifier = {
  async verifyAccessToken(token) {
    try {
      const info = await provider.verifyAccessToken(token);
      console.log(`[mcp] verifyAccessToken OK agent=${info.extra?.agent?.agentId}`);
      return info;
    } catch (e) {
      console.log(`[mcp] verifyAccessToken FAILED: ${e?.message || e}`);
      throw e;
    }
  },
};

app.all(
  "/mcp",
  (req, res, next) => {
    // Express next() does not await downstream middleware. Finish the meter
    // when the response closes, including requests rejected by authentication.
    void withReadUsage("mcp", () => new Promise(resolve => {
      res.once("close", resolve);
      next();
    }))(req, res);
  },
  requireBearerAuth({ verifier: loggingVerifier, resourceMetadataUrl }),
  express.json({ limit: '28mb' }),
  async (req, res) => {
    const companyId = MCP_COMPANY_ID.value();
    const agent = req.auth?.extra?.agent;
    if (!agent) {
      res.status(403).json({ error: "agent not resolved" });
      return;
    }
    identifyProgramReadUsage({ companyId, agent });
    const server = createMcpServer(companyId, agent);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on("close", () => {
      transport.close();
      server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  }
);

export const mcp = onRequest({ region: REGION, secrets: [MCP_PASSPHRASE, MCP_COMPANY_ID] }, app);

