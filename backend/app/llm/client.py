"""Generic OpenAI-compatible chat client.

Works with OpenAI, Ollama (>=0.1.30), SiliconFlow, DeepSeek, Together, and any provider that
exposes the /v1/chat/completions endpoint. When the provider does not support tool calling we
fall back to JSON-mode prompting (instructing the model to emit a single JSON object).
"""
from __future__ import annotations

import json
import logging
import re
import time
from typing import Any

import httpx

from ..config import LLMConfig

log = logging.getLogger("storage.llm")

CONNECT_TIMEOUT = 8


class LLMError(RuntimeError):
    """str(exc) 带着上游的原话, 只进日志; 给人看的是下面两句。

    unreachable: 压根没问到模型时的原因 ("密钥不对或者过期了")。空串 = 问到了, 回答没法用。
    """

    def __init__(self, message: str, *, unreachable: str = ""):
        super().__init__(message)
        self.unreachable = unreachable

    @property
    def brief(self) -> str:
        """接在"模型"后面的半句, 会念出来。"""
        return "连不上" if self.unreachable else "没答明白"

    @property
    def why(self) -> str:
        return self.brief + (f": {self.unreachable}" if self.unreachable else "")


# HTTP 状态码 → 人话。没列的 5xx 是对方的问题, 其余是请求本身被拒。
_HTTP_WHY = {
    401: "密钥不对或者过期了", 402: "余额不足", 403: "密钥没有权限", 404: "地址或模型名不对",
    429: "请求太频繁, 或者额度用完了",
}


class LLMTruncated(LLMError):
    """输出被 max_tokens 截断。

    单拎出来是因为它可以**重试救回来**, 而其它 LLMError 不能。
    截断最恶劣的形态是 tool_use 的 input JSON 断在一半 —— 服务端返回的
    arguments 会缺字段甚至整个为空, 于是"我用完一瓶水、拿了螺丝刀和卷尺"这类
    多物品语句会静默丢掉全部 operations。以前这里不检查 stop_reason,
    截断结果被当成正常解析结果往下走, 这就是多物品操作老是不对的头号原因。
    """

    def __init__(self, message: str, *, max_tokens: int = 0):
        super().__init__(message)
        self.max_tokens = max_tokens


# 关思考的参数各家叫法不一样, 一起带上: DeepSeek/GLM/豆包、硅基流动/阿里百炼、vLLM。多数服务商不认识的
# 就当没看见; 较真的会直接拒掉, 那就去掉再问一次, 并且记住这家不收, 别每句话都先碰一次钉子。
_NO_THINKING = {
    "thinking": {"type": "disabled"},
    "enable_thinking": False,
    "chat_template_kwargs": {"enable_thinking": False},
}
_refuses_no_thinking: set[tuple[str, str]] = set()      # (base_url, model)
# 本机 Ollama 上的 qwen3 上面几个参数全都不理 (0.10.1 实测), 只认写在话里的这个开关。
_QWEN3 = re.compile(r"qwen-?3", re.I)


def _strip_json(text: str) -> str:
    """Extract a JSON object from the model output, tolerating ```json fences and prose."""
    text = text.strip()
    # Remove ``` fences if present.
    fence = re.search(r"```(?:json)?\s*(\{.*?\})\s*```", text, flags=re.DOTALL)
    if fence:
        return fence.group(1)
    # First top-level JSON object.
    start = text.find("{")
    if start == -1:
        return text
    depth = 0
    for i, ch in enumerate(text[start:], start=start):
        if ch == "{":
            depth += 1
        elif ch == "}":
            depth -= 1
            if depth == 0:
                return text[start : i + 1]
    return text[start:]


class LLMClient:
    def __init__(self, cfg: LLMConfig):
        self.cfg = cfg

    @property
    def _is_anthropic(self) -> bool:
        return getattr(self.cfg, "api_format", "openai") == "anthropic"

    @property
    def _headers(self) -> dict[str, str]:
        h = {"Content-Type": "application/json"}
        if self._is_anthropic:
            h["anthropic-version"] = "2023-06-01"
            if self.cfg.api_key:
                # 官方要求 x-api-key; cc-trans 等网关同时接受 x-api-key 和 Bearer。
                h["x-api-key"] = self.cfg.api_key
        elif self.cfg.api_key:
            h["Authorization"] = f"Bearer {self.cfg.api_key}"
        return h

    @property
    def _url(self) -> str:
        base = self.cfg.base_url.rstrip("/")
        if self._is_anthropic:
            # 用户可能填 https://api.anthropic.com 或 http://nas:8787/v1 — 统一成 /v1/messages。
            if base.endswith("/v1"):
                base = base[: -len("/v1")].rstrip("/")
            return base + "/v1/messages"
        return base + "/chat/completions"

    @staticmethod
    def _tools_to_anthropic(tools: list[dict[str, Any]]) -> list[dict[str, Any]]:
        """OpenAI function-tools → Anthropic tool schema."""
        out = []
        for t in tools:
            fn = t.get("function") or {}
            out.append({
                "name": fn.get("name", ""),
                "description": fn.get("description", ""),
                "input_schema": fn.get("parameters") or {"type": "object"},
            })
        return out

    def _effective_max_tokens(self, override: int | None) -> int:
        return int(override or getattr(self.cfg, "max_tokens", 0) or 1024)

    def _can_force_tool(self) -> bool:
        """能不能把 tool_choice 钉死到某个工具上。

        Anthropic 侧有个硬限制: **扩展思考开着的时候不允许强制工具调用**。
        实测 claude-opus-4-8 + thinking 未显式关闭 + tool_choice={"type":"tool"}
        会被网关直接拒掉 (返回一张 404 HTML 页, 连 JSON 错误都不是)。
        所以只有 thinking 明确 disabled 时才敢钉死; 其余情况退回 auto ——
        思考对多物品语句的拆分准确度是有帮助的, 不值得为了钉工具把它关掉。
        OpenAI 协议没有这个约束。
        """
        if not self._is_anthropic:
            return True
        return getattr(self.cfg, "thinking", "") == "disabled"

    async def chat(
        self,
        messages: list[dict[str, Any]],
        *,
        tools: list[dict[str, Any]] | None = None,
        force_json: bool = False,
        force_tool: str = "",
        max_tokens: int | None = None,
    ) -> dict[str, Any]:
        """Return a normalized result: {content: str, tool_calls: list[{name, arguments(dict)}]}.

        force_tool: 工具名。给了就尽量把 tool_choice 钉死到它上面, 省掉"模型改用散文回答
        → 再发一轮 chat_json"那条又慢又不准的退路。受 _can_force_tool() 约束。
        max_tokens: 覆盖配置里的值 —— 截断重试时用更大的预算再打一次。
        """
        use_tools = bool(tools) and self.cfg.supports_tools
        pin_tool = bool(force_tool) and use_tools and self._can_force_tool()
        if self._is_anthropic:
            # Anthropic /v1/messages: system 是顶层字段, max_tokens 必填。
            # 不传 temperature —— Claude 新家族 (Opus 4.7+/Sonnet 5/Fable 5) 已移除该参数, 传了直接 400;
            # 关键参数只有 model + thinking(mode) + output_config.effort (均可选, 留空不传)。
            system_parts = [m.get("content") or "" for m in messages if m.get("role") == "system"]
            msgs = [
                {"role": m["role"], "content": m.get("content") or ""}
                for m in messages
                if m.get("role") in ("user", "assistant")
            ]
            payload = {
                "model": self.cfg.model,
                "messages": msgs,
                "max_tokens": self._effective_max_tokens(max_tokens),
            }
            thinking = getattr(self.cfg, "thinking", "")
            if thinking in ("adaptive", "disabled"):
                payload["thinking"] = {"type": thinking}
            effort = getattr(self.cfg, "effort", "")
            if effort:
                payload["output_config"] = {"effort": effort}
            if system_parts:
                payload["system"] = "\n\n".join(p for p in system_parts if p)
            if use_tools:
                payload["tools"] = self._tools_to_anthropic(tools)
                payload["tool_choice"] = (
                    {"type": "tool", "name": force_tool} if pin_tool else {"type": "auto"}
                )
            # force_json: Anthropic 没有 response_format, 依赖 prompt 约束 + _strip_json。
        else:
            payload = {
                "model": self.cfg.model,
                "messages": messages,
                "temperature": self.cfg.temperature,
            }
            payload["max_tokens"] = self._effective_max_tokens(max_tokens)
            if self.cfg.thinking == "disabled":
                if (self.cfg.base_url, self.cfg.model) not in _refuses_no_thinking:
                    payload.update(_NO_THINKING)
                if _QWEN3.search(self.cfg.model):
                    *before, last = messages
                    payload["messages"] = [*before, {**last, "content": f"{last.get('content') or ''} /no_think"}]
            if use_tools:
                payload["tools"] = tools
                payload["tool_choice"] = (
                    {"type": "function", "function": {"name": force_tool}}
                    if pin_tool else "auto"
                )
            elif force_json:
                # Many OpenAI-compatible servers honor this; safe to set even if ignored.
                payload["response_format"] = {"type": "json_object"}

        log.debug("LLM request → %s model=%s tools=%s msgs=%d",
                  self._url, self.cfg.model, use_tools, len(messages))
        started = time.time()
        try:
            # 地址不通的早点放弃, 好退回本地的答案; 连上了就耐心等。
            timeout = httpx.Timeout(self.cfg.timeout, connect=min(CONNECT_TIMEOUT, self.cfg.timeout))
            async with httpx.AsyncClient(timeout=timeout) as client:
                resp = await client.post(self._url, headers=self._headers, json=payload)
        except httpx.HTTPError as exc:
            log.error("LLM request failed: %s %s", type(exc).__name__, exc)
            slow = isinstance(exc, (httpx.ReadTimeout, httpx.WriteTimeout, httpx.PoolTimeout))
            raise LLMError(f"LLM request failed: {type(exc).__name__} {exc}",
                           unreachable=f"等了 {self.cfg.timeout} 秒没有回答" if slow else "网络不通, 或者地址填错了",
                           ) from exc

        elapsed_ms = (time.time() - started) * 1000
        if resp.status_code >= 400:
            log.error("LLM HTTP %d after %.0fms: %s", resp.status_code, elapsed_ms, resp.text[:500])
            if resp.status_code in (400, 422) and "enable_thinking" in payload:
                _refuses_no_thinking.add((self.cfg.base_url, self.cfg.model))
                log.warning("%s 不认关思考的参数, 去掉重试, 以后不再带", self.cfg.model)
                return await self.chat(messages, tools=tools, force_json=force_json,
                                       force_tool=force_tool, max_tokens=max_tokens)
            if pin_tool and resp.status_code not in (401, 402, 403, 429):
                # 钉死工具是个优化, 不该成为单点故障: 有些网关/模型组合直接拒掉这种请求
                # (实测会返回 404 HTML)。退回 auto 再打一次, 别让整条语音链路挂在这。
                log.warning("LLM 拒绝了钉死工具的请求, 退回 tool_choice=auto 重试")
                return await self.chat(messages, tools=tools, force_json=force_json,
                                       force_tool="", max_tokens=max_tokens)
            raise LLMError(f"LLM HTTP {resp.status_code}: {resp.text[:500]}",
                           unreachable=_HTTP_WHY.get(resp.status_code) or (
                               "模型服务出错了" if resp.status_code >= 500 else "请求被拒绝了"))

        try:
            data = resp.json()
        except ValueError as exc:
            raise LLMError(f"LLM 返回的不是 JSON: {resp.text[:300]}", unreachable="地址不对, 对面不是模型服务") from exc
        usage = data.get("usage") or {}
        budget = self._effective_max_tokens(max_tokens)
        if self._is_anthropic:
            stop_reason = data.get("stop_reason") or ""
            log.info("LLM ok %d %.0fms tokens=%s stop=%s",
                     resp.status_code, elapsed_ms,
                     f"{usage.get('input_tokens','?')}/{usage.get('output_tokens','?')}",
                     stop_reason)
            if stop_reason == "max_tokens":
                raise LLMTruncated(
                    f"输出在 max_tokens={budget} 处被截断 "
                    f"(output_tokens={usage.get('output_tokens','?')})",
                    max_tokens=budget,
                )
            blocks = data.get("content")
            if not isinstance(blocks, list):
                raise LLMError(f"Unexpected LLM response shape: {data}")
            content = ""
            tool_calls_norm: list[dict[str, Any]] = []
            for block in blocks:
                btype = block.get("type")
                if btype == "text":
                    content += block.get("text") or ""
                elif btype == "tool_use":
                    tool_calls_norm.append({
                        "name": block.get("name", ""),
                        "arguments": block.get("input") or {},
                    })
            return {"content": content, "tool_calls": tool_calls_norm, "raw": data}

        log.info("LLM ok %d %.0fms tokens=%s",
                 resp.status_code, elapsed_ms,
                 f"{usage.get('prompt_tokens','?')}/{usage.get('completion_tokens','?')}")
        try:
            choice = data["choices"][0]
            message = choice["message"]
        except (KeyError, IndexError) as exc:
            raise LLMError(f"Unexpected LLM response shape: {data}") from exc

        if choice.get("finish_reason") == "length":
            raise LLMTruncated(
                f"输出在 max_tokens={budget} 处被截断 "
                f"(completion_tokens={usage.get('completion_tokens','?')})",
                max_tokens=budget,
            )

        # 有的服务商把思考过程混在正文里, 里面打草稿的 JSON 不是答案。
        content = re.sub(r"<think>.*?</think>", "", message.get("content") or "", flags=re.S).strip()
        tool_calls_norm = []

        for tc in message.get("tool_calls") or []:
            fn = tc.get("function", {})
            name = fn.get("name", "")
            args_raw = fn.get("arguments", "{}")
            if isinstance(args_raw, str):
                try:
                    args = json.loads(args_raw or "{}")
                except json.JSONDecodeError:
                    args = {}
            else:
                args = args_raw or {}
            tool_calls_norm.append({"name": name, "arguments": args})

        return {"content": content, "tool_calls": tool_calls_norm, "raw": data}

    async def chat_json(
        self, messages: list[dict[str, Any]], *, schema_hint: str = "",
        max_tokens: int | None = None,
    ) -> dict[str, Any]:
        """Convenience: ask for strict JSON, parse it. Schema_hint is appended to last user msg."""
        msgs = [dict(m) for m in messages]
        if schema_hint:
            msgs.append({
                "role": "system",
                "content": (
                    "You MUST respond with a single valid JSON object and nothing else. "
                    "Schema:\n" + schema_hint
                ),
            })
        result = await self.chat(msgs, force_json=True, max_tokens=max_tokens)
        text = _strip_json(result["content"])
        try:
            return json.loads(text)
        except json.JSONDecodeError as exc:
            raise LLMError(f"Model did not return valid JSON: {result['content'][:500]}") from exc
