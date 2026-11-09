import { useEffect } from 'react';
import { showToast } from '../../Toast';
import type { PerformancePackageService } from '../../../services/live2d/PerformancePackageService';
import type { PerformanceResourceData } from './usePerformanceResourceData';

// Keep acknowledgements across settings remounts, scoped to the app service and project.
const notified = new WeakMap<PerformancePackageService, Map<string, Set<string>>>();

export function usePerformanceIssueNotifications(data: PerformanceResourceData, active: boolean) {
  useEffect(() => {
    if (!active || data.loading || !data.packages) return;
    let projects = notified.get(data.packages);
    if (!projects) { projects = new Map(); notified.set(data.packages, projects); }
    const project = data.project?.rootPath ?? '';
    let seen = projects.get(project);
    if (!seen) { seen = new Set(); projects.set(project, seen); }
    const messages = new Map<string, string>();
    if (data.error) messages.set(`read:${data.error}`, `${data.error} 请刷新资源重试。`);
    for (const issue of data.packages.getUpdateDiagnostics()) {
      messages.set(`update:${issue.key}`, `动作包 ${issue.key} 更新失败，继续使用原有版本。确认文件可读取后刷新资源重试。`);
    }
    for (const issue of data.snapshot?.diagnostics ?? []) {
      if (issue.code === 'annotation-unresolved') continue;
      messages.set(`catalog:${issue.code}:${issue.model}:${issue.kind}:${issue.key}`,
        issue.code === 'annotation-conflict'
          ? `${issue.key ?? issue.model} 有不同说明，请选择该资源填写本项目使用的说明。`
          : `资源 ${issue.key ?? issue.model ?? ''} 读取失败。确认文件路径后刷新资源重试。`);
    }
    for (const item of data.snapshot?.unresolvedAnnotations ?? []) {
      const resource = item.annotation.resource;
      const path = resource.kind === 'modelEntry' ? `${resource.model} · ${resource.key}` : resource.file;
      messages.set(`annotation:${item.annotation.kind}:${path}`, `说明对应的资源未找到：${path}。说明已保留，恢复文件后刷新资源。`);
    }
    for (const issue of data.snapshot?.externalDiagnostics ?? []) {
      messages.set(`external:${issue.reference}`, `动作文件 ${issue.reference} 读取失败。确认文件可读取后刷新资源重试。`);
    }
    for (const read of data.snapshot?.reads ?? []) {
      for (const issue of read.diagnostics) {
        const path = issue.reference || issue.model;
        messages.set(`model:${path}`, `模型文件 ${path} 读取失败。确认模型及动作文件存在后刷新资源。`);
      }
    }
    for (const report of data.reports) {
      if (report.registered && report.compatibility.status === 'compatible') continue;
      messages.set(`playback:${report.resource.runtimeKey}:${report.registered}:${report.compatibility.status}`,
        `${report.resource.asset.source}：${!report.registered
          ? '此动作无法在当前模型上播放，请换一个动作或模型。'
          : '此动作与当前模型不完全匹配，已播放可用部分。'}`);
    }
    const fresh = [...messages].filter(([key]) => !seen.has(key));
    if (!fresh.length) return;
    for (const [key] of fresh) seen.add(key);
    showToast(fresh.map(([, message]) => message).join('\n'), 'warning');
  }, [active, data]);
}
