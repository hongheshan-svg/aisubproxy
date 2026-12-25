'use strict';
const PLAN_LABELS = {
    gemini_ai_pro: 'Google AI Pro',
    gemini_ultra_5x: 'Google AI Ultra 5x',
    gemini_ultra_20x: 'Google AI Ultra 20x',
    gemini_ai_ultra: 'Google AI Ultra'
};
const TASK_STATE_LABELS = {
    running: '正在开通处理中',
    success: '已开通成功',
    failed: '未完成（兑换码可重试）',
    manual: '待管理员核实',
    maintenance: '系统维护中'
};

function describeGeminiOrder(data) {
    const plan = data.plan_label || PLAN_LABELS[data.plan_type] || 'Gemini 订阅';
    const lines = [`${plan} · ${data.status || '状态未知'}`];
    if (data.usedAt) lines.push(`使用时间：${new Date(data.usedAt).toLocaleString()}`);
    if (data.task) {
        const stateText = TASK_STATE_LABELS[data.task.status] || data.task.status || '';
        lines.push(`任务状态：${stateText}${Number.isFinite(Number(data.task.progress)) ? ` (${data.task.progress}%)` : ''}`);
        if (data.task.message) lines.push(`说明：${data.task.message}`);
    }
    return lines.join('\n');
}

const subForm = document.getElementById('subLookup');
if (subForm) subForm.onsubmit = async event => {
    event.preventDefault();
    const field = document.getElementById('code'), answer = document.getElementById('answer');
    const button = subForm.querySelector('button');
    const cdk = field.value.trim();
    if (!cdk) return;
    field.disabled = button.disabled = true;
    answer.textContent = '正在查询订单状态…';
    try {
        const res = await window.AppClient.requestJson(`/api/cdk/query?cdk=${encodeURIComponent(cdk)}`);
        if (!res.success || !res.data) throw new Error(res.message || '未查询到该兑换码');
        answer.textContent = describeGeminiOrder(res.data);
    } catch (error) {
        answer.textContent = error.message || '查询失败';
    } finally {
        field.disabled = button.disabled = false;
    }
};
