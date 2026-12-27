'use strict';
(() => {
    const $ = id => document.getElementById(id);
    const { requestJson, createPoller } = window.AppClient;
    const visible = () => !document.hidden && navigator.onLine;
    const PLAN_LABELS = {
        claude_pro: 'Claude Pro',
        claude_max_5x: 'Claude Max 5x',
        claude_max_20x: 'Claude Max 20x'
    };
    const VALID_REGIONS = new Set(['US', 'SG', 'PH', 'ID', 'MY']);
    const SESSION_KEY_RE = /^sk-ant-sid[a-zA-Z0-9_-]{20,}$/;
    const STORAGE_KEY = 'kc.pendingClaudeActivation';
    const terminal = new Set(['success', 'failed', 'manual', 'maintenance']);

    let verifiedCdk = '', jobKey = '', busy = false, completed = false;
    let socket = null, reconnectTimer = null, heartbeatTimer = null, reconnectCount = 0, lastMessageAt = 0;
    let progressValue = 0, validationTimer = null;

    function remember() {
        try { sessionStorage.setItem(STORAGE_KEY, JSON.stringify({ cdk: verifiedCdk, jobKey })); } catch (_) { }
    }
    function forget() { try { sessionStorage.removeItem(STORAGE_KEY); } catch (_) { } }
    function status(message, kind = 'info') {
        $('statusMessage').textContent = message;
        $('statusMessage').className = `status-message status-${kind}`;
        $('statusMessage').style.display = 'block';
    }
    function loading(button, value, text) {
        button.disabled = value;
        button.setAttribute('aria-busy', String(value));
        button.querySelector('.loader').style.display = value ? 'block' : 'none';
        if (text) button.querySelector('.btn-text').textContent = text;
    }
    function lock(value) {
        busy = value;
        $('cookieInput').disabled = value;
        $('regionSelect').disabled = value;
        $('backToStep1').disabled = value;
        document.querySelectorAll('.tab-btn').forEach(b => { b.disabled = value; });
        loading($('startBtn'), value, value ? '正在处理，请稍候' : '校验并开始开通');
    }
    function flow(step, state) {
        const labels = { pending: '等待兑换', cdk_ok: '粘贴凭证', running: '正在处理', success: '开通完成', failed: '未完成', manual: '待核实', maintenance: '维护中' };
        $('flowStatusBadge').textContent = labels[state] || labels.pending;
        $('flowStatusBadge').className = `flow-badge ${state}`;
        document.querySelectorAll('.step-item').forEach(item => {
            const n = Number(item.dataset.step);
            item.classList.toggle('active', n === step);
            item.classList.toggle('done', n < step || state === 'success');
        });
    }
    function progress(value, message, state) {
        if (Number.isFinite(Number(value))) progressValue = Math.max(progressValue, Math.min(100, Number(value)));
        $('taskProgress').style.display = 'block';
        $('taskProgressBar').style.width = `${progressValue}%`;
        $('taskProgressBar').classList.toggle('error', state === 'failed');
        $('taskProgressPercent').textContent = `${Math.round(progressValue)}%`;
        $('taskProgressText').textContent = message || '正在处理…';
        document.querySelector('[role="progressbar"]').setAttribute('aria-valuenow', String(progressValue));
    }
    function switchTab(tab) {
        document.querySelectorAll('.tab-btn').forEach(b => {
            const selected = b.dataset.tab === tab;
            b.classList.toggle('active', selected);
            b.setAttribute('aria-pressed', String(selected));
        });
        $('redeemSection').style.display = tab === 'redeem' ? 'block' : 'none';
        $('querySection').style.display = tab === 'query' ? 'block' : 'none';
        $('flowStepper').style.display = $('flowStatusBadge').style.display = tab === 'query' ? 'none' : '';
        $('statusMessage').style.display = 'none';
        if (tab === 'query') {
            $('queryInput').value = verifiedCdk || $('cdkInput').value;
            $('queryInput').focus();
        }
    }
    function showCredentialStep(planLabel, defaultRegion) {
        $('step1').style.display = 'none';
        $('step2').style.display = 'block';
        $('redeemCdkInfo').textContent = `已验证兑换码　${verifiedCdk}`;
        $('redeemCdkInfo').style.display = 'block';
        $('redeemPlanInfo').textContent = planLabel ? `开通套餐　${planLabel}` : 'Claude 任务已创建';
        $('redeemPlanInfo').style.display = 'block';
        if (defaultRegion && VALID_REGIONS.has(defaultRegion)) {
            $('regionSelect').value = defaultRegion;
        }
    }

    function parseClaudeCredentialInput() {
        const raw = $('cookieInput').value.trim();
        if (!raw) throw new Error('请先粘贴 claude.ai Cookies JSON 或 sessionKey');
        if (SESSION_KEY_RE.test(raw)) {
            return { raw, count: 1, mode: 'sessionKey' };
        }
        let list = [];
        if (raw.startsWith('[') || raw.startsWith('{')) {
            let parsed;
            try { parsed = JSON.parse(raw); }
            catch (_) { throw new Error('JSON 格式不完整，请重新从 Cookie-Editor 导出完整 claude.ai Cookies'); }
            if (Array.isArray(parsed)) {
                list = parsed;
            } else if (Array.isArray(parsed?.cookies)) {
                list = parsed.cookies;
            } else if (typeof parsed?.sessionKey === 'string' && parsed.sessionKey.trim().length >= 20) {
                list = [{ name: 'sessionKey', value: parsed.sessionKey.trim(), domain: '.claude.ai' }];
            } else if (typeof parsed?.cookieHeader === 'string') {
                list = parsed.cookieHeader.split(';').map(s => {
                    const i = s.indexOf('=');
                    return i > 0 ? { name: s.slice(0, i).trim(), value: s.slice(i + 1).trim(), domain: '.claude.ai' } : null;
                }).filter(Boolean);
            }
        } else if (raw.includes('=')) {
            list = raw.replace(/^cookie\s*:\s*/i, '').split(';').map(s => {
                const i = s.indexOf('=');
                return i > 0 ? { name: s.slice(0, i).trim(), value: s.slice(i + 1).trim(), domain: '.claude.ai' } : null;
            }).filter(Boolean);
        }

        const claudeCookies = list.filter(c => {
            if (!c || !c.name || !c.value) return false;
            const d = String(c.domain || '.claude.ai').toLowerCase().replace(/^\./, '');
            return d === 'claude.ai' || d.endsWith('.claude.ai') || d === 'claude.com' || d.endsWith('.claude.com') || d === 'anthropic.com' || d.endsWith('.anthropic.com');
        });
        const sessionCookie = claudeCookies.find(c => c.name === 'sessionKey' && String(c.value).trim().length >= 20);
        if (!sessionCookie) {
            throw new Error('未识别到有效的 Claude sessionKey，请确认已在 claude.ai 登录后使用 Cookie-Editor 导出');
        }
        return { raw, count: claudeCookies.length, mode: 'cookies' };
    }

    function stopSocket() {
        clearTimeout(reconnectTimer);
        clearInterval(heartbeatTimer);
        if (socket) {
            const old = socket;
            socket = null;
            old.onclose = old.onmessage = old.onerror = old.onopen = null;
            old.close();
        }
    }
    function applyTask(task) {
        if (!task || completed || (task.jobKey && task.jobKey !== jobKey)) return;
        const state = task.status || 'running';
        flow(3, state);
        progress(state === 'success' ? 100 : task.progress, task.message, state);
        if (!terminal.has(state)) return;
        completed = true;
        taskPoller.stop();
        stopSocket();
        forget();
        lock(false);
        $('cookieInput').value = '';
        const isSuccess = state === 'success';
        status(task.message || (isSuccess ? 'Claude 订阅已开通' : '处理未完成，请查询状态或联系管理员'), isSuccess ? 'success' : state === 'manual' ? 'info' : 'error');
        $('startBtn').querySelector('.btn-text').textContent = isSuccess ? '开通完成' : state === 'manual' ? '等待管理员核实' : '重新校验并开通';
        $('startBtn').disabled = isSuccess || state === 'manual';
    }
    function connectSocket() {
        if (!jobKey || completed || !navigator.onLine) return;
        if (socket && [WebSocket.OPEN, WebSocket.CONNECTING].includes(socket.readyState)) return;
        const current = new WebSocket(`${location.protocol === 'https:' ? 'wss:' : 'ws:'}//${location.host}`);
        socket = current;
        lastMessageAt = Date.now();
        clearInterval(heartbeatTimer);
        heartbeatTimer = setInterval(() => {
            if (socket !== current) return;
            if (Date.now() - lastMessageAt >= 45000) { current.close(); return; }
            if (current.readyState === WebSocket.OPEN) current.send(JSON.stringify({ type: 'ping', ts: Date.now() }));
        }, 15000);
        current.onopen = () => {
            if (socket !== current) return;
            reconnectCount = 0;
            current.send(JSON.stringify({ type: 'subscribe', jobKey }));
        };
        current.onmessage = event => {
            if (socket !== current) return;
            lastMessageAt = Date.now();
            try {
                const data = JSON.parse(event.data);
                if (['snapshot', 'progress', 'status'].includes(data.type)) applyTask(data);
            } catch (_) { }
        };
        current.onclose = () => {
            if (socket !== current) return;
            socket = null;
            clearInterval(heartbeatTimer);
            if (completed || !jobKey) return;
            taskPoller.refresh();
            reconnectTimer = setTimeout(connectSocket, Math.min(30000, 1000 * 2 ** Math.min(reconnectCount++, 5)));
        };
        current.onerror = () => { current.close(); };
    }
    async function queryCode(cdk) {
        const result = await requestJson(`/api/cdk/query?cdk=${encodeURIComponent(cdk)}`);
        if (!result.success) throw new Error(result.message || '查询失败');
        return result.data;
    }
    const taskPoller = createPoller(async () => {
        if (!jobKey || completed) return;
        const expected = jobKey;
        const data = await queryCode(verifiedCdk);
        if (jobKey === expected && data.task?.jobKey === expected) applyTask(data.task);
    }, { interval: () => socket?.readyState === WebSocket.OPEN ? 20000 : 5000, shouldRun: visible });

    function track(key, snapshot) {
        stopSocket();
        jobKey = key;
        completed = false;
        remember();
        switchTab('redeem');
        showCredentialStep();
        lock(true);
        flow(3, 'running');
        progress(3, '正在同步 Claude 任务进度…');
        if (snapshot) applyTask(snapshot);
        if (!completed) { taskPoller.start(); connectSocket(); }
    }

    $('redeemBtn').addEventListener('click', async () => {
        const cdk = $('cdkInput').value.trim();
        if (!cdk) { status('请输入兑换码', 'error'); $('cdkInput').focus(); return; }
        if ($('redeemBtn').disabled) return;
        loading($('redeemBtn'), true, '正在验证…');
        try {
            const result = await requestJson('/api/verify-cdk', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ cdk })
            });
            if (!result.success) throw new Error(result.message || '兑换码无效');
            const planType = result.data?.plan_type || '';
            if (planType.startsWith('gemini_')) {
                location.assign('/gemini.html#' + new URLSearchParams({ cdk }));
                return;
            }
            if (!planType.startsWith('claude_')) {
                location.assign('/#' + new URLSearchParams({ cdk }));
                return;
            }
            verifiedCdk = cdk;
            if (result.data?.jobKey) { track(result.data.jobKey); return; }
            showCredentialStep(
                result.data?.plan_label || PLAN_LABELS[planType] || 'Claude',
                result.data?.default_region || 'US'
            );
            flow(2, 'cdk_ok');
            $('statusMessage').style.display = 'none';
            $('cookieInput').focus();
        } catch (error) {
            status(error.message || '验证失败', 'error');
        } finally {
            loading($('redeemBtn'), false, '验证兑换码');
        }
    });

    $('startBtn').addEventListener('click', async () => {
        if (busy) return;
        clearTimeout(validationTimer);
        let parsed;
        try { parsed = parseClaudeCredentialInput(); } catch (error) { status(error.message, 'error'); return; }
        if (!verifiedCdk) { status('请先验证兑换码', 'error'); return; }
        completed = false;
        progressValue = 0;
        lock(true);
        flow(3, 'running');
        progress(3, '正在提交 Claude 开通请求…');
        try {
            const result = await requestJson('/api/run-process', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    cdk: verifiedCdk,
                    session: parsed.raw,
                    region: $('regionSelect').value
                })
            });
            if (!result.success || !result.jobKey) throw new Error(result.message || '未能创建任务');
            $('cookieInput').value = '';
            track(result.jobKey);
        } catch (error) {
            lock(false);
            flow(2, 'failed');
            status(error.message || '提交失败', 'error');
        }
    });

    $('queryBtn').addEventListener('click', async () => {
        const cdk = $('queryInput').value.trim();
        if (!cdk) { status('请输入兑换码', 'error'); return; }
        loading($('queryBtn'), true, '查询中…');
        try {
            const data = await queryCode(cdk);
            if (data.task) { verifiedCdk = cdk; progressValue = 0; track(data.task.jobKey, data.task); }
            else status(`${data.plan_label || 'Claude'}　${data.status}${data.usedAt ? `，使用时间：${data.usedAt}` : ''}`, 'info');
        } catch (error) {
            status(error.message, 'error');
        } finally {
            loading($('queryBtn'), false, '查询状态');
        }
    });

    $('backToStep1').addEventListener('click', () => {
        if (busy) return;
        stopSocket(); taskPoller.stop(); forget();
        jobKey = verifiedCdk = ''; completed = false; progressValue = 0;
        lock(false);
        $('cookieInput').value = '';
        $('step1').style.display = 'block'; $('step2').style.display = 'none';
        $('taskProgress').style.display = $('statusMessage').style.display = 'none';
        flow(1, 'pending'); $('cdkInput').focus();
    });

    $('cookieInput').addEventListener('input', () => {
        clearTimeout(validationTimer);
        validationTimer = setTimeout(() => {
            if (busy || !$('cookieInput').value.trim()) return;
            try {
                const parsed = parseClaudeCredentialInput();
                status(parsed.mode === 'sessionKey'
                    ? '已检测到有效的 Claude sessionKey，点击下方按钮开始校验并开通。'
                    : `已检测到 ${parsed.count} 个有效 Claude Cookie（含 sessionKey），点击下方按钮开始校验并开通。`, 'success');
            } catch (error) {
                status(error.message, 'error');
            }
        }, 250);
    });

    document.querySelectorAll('.tab-btn').forEach(b => b.addEventListener('click', () => { if (!busy) switchTab(b.dataset.tab); }));
    [['cdkInput', 'redeemBtn'], ['queryInput', 'queryBtn']].forEach(([input, button]) => $(input).addEventListener('keydown', e => { if (e.key === 'Enter') $(button).click(); }));

    flow(1, 'pending');
    const linked = new URLSearchParams(location.hash.slice(1)).get('cdk');
    if (linked && linked.length <= 32) {
        history.replaceState(null, '', location.pathname);
        $('cdkInput').value = linked;
        $('redeemBtn').click();
        return;
    }
    try {
        const saved = JSON.parse(sessionStorage.getItem(STORAGE_KEY));
        if (saved?.cdk && saved?.jobKey) {
            verifiedCdk = saved.cdk;
            $('cdkInput').value = verifiedCdk;
            track(saved.jobKey);
        }
    } catch (_) { }
})();
