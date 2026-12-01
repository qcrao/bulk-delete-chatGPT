/**
 * ChatGPT Bulk Delete - Bulk Export Conversations Operation
 *
 * Exports the selected conversations as Markdown with their images
 * (conversationExport.js does the work). Injected by the popup after the
 * run has been claimed, like the delete and archive scripts.
 */

(function run() {
  'use strict';

  if (!window.ChatGPTBulkDelete || !window.ChatGPTBulkDelete.initialized || !window.ChatGPTExport) {
    console.error('[BulkExport] Core system not ready, deferring execution');
    setTimeout(run, 50);
    return;
  }

  const core = window.ChatGPTBulkDelete;
  const utils = core.utils;
  const t = (key, params) => window.BDI18n.t(key, params);
  const buttonId = BUTTON_IDS.BULK_EXPORT;

  async function performBulkExport() {
    return core.executeOperation('bulkExport', async () => {
      const CommonUtils = core.getModule('CommonUtils');
      const ChromeUtils = core.getModule('ChromeUtils');

      if (!window.ChatGPTApi || !window.ChatGPTApi.canExport()) {
        ChromeUtils.sendComplete(buttonId, { processedCount: 0, skippedCount: 0, totalCount: 0, unavailable: true });
        return;
      }

      // One chat can be listed twice (project folder + Recents). A selected
      // row without a link can't be exported: it is reported as skipped.
      const routes = [];
      let noRoute = 0;
      for (const checkbox of CommonUtils.getSelectedConversations()) {
        const route = checkbox?.dataset?.bulkDeleteRoute;
        if (!route) noRoute++;
        else if (!routes.includes(route)) routes.push(route);
      }
      if (routes.length === 0) {
        ChromeUtils.sendComplete(buttonId, { processedCount: 0, skippedCount: noRoute, totalCount: noRoute });
        return;
      }

      const settings = window.ChatGPTBulkDeleteOperationSettings || {};
      const runId = settings.runId || null;
      // Free plan: only the first N selected.
      const maxPerRun = Number(settings.maxPerRun);
      let selected = routes;
      let limitedFrom = 0;
      if (Number.isFinite(maxPerRun) && maxPerRun > 0 && routes.length > maxPerRun) {
        limitedFrom = routes.length;
        selected = routes.slice(0, maxPerRun);
      }

      // The background sets this when the server refuses a run that had
      // already started; it is checked before every request.
      const signal = {
        get cancelled() {
          const abort = window.ChatGPTBulkDeleteAbort;
          return Boolean(runId && abort && abort.runId === runId);
        }
      };

      Promise.resolve(APIUtils.sendEvent(EVENTS.EXPORT, selected.length)).catch(() => {});
      ChromeUtils.sendProgress(buttonId, 0);
      utils.log('log', `Exporting ${selected.length} conversation(s)`);

      const result = await window.ChatGPTExport.exportConversations(selected, {
        signal,
        // Each row shows "Exporting…", then "✓ Exported" as soon as it is done.
        onItem: (route, rowState) => window.ChatGPTExport.setRowState(route, rowState),
        onProgress: ({ phase, done, total }) => {
          if (phase === 'conversation' || phase === 'packing') {
            ChromeUtils.sendProgress(buttonId, Math.min(99, Math.round((done / Math.max(1, total)) * 100)));
          }
        }
      });

      const aborted = result.stoppedBy === 'cancelled' && signal.cancelled;
      utils.log('log', `EXPORT completed: ${result.exported} exported, ${result.failed.length} failed, ` +
        `${result.images} image(s), ${result.imageFailures} image failure(s)` +
        (result.stoppedBy ? `, stopped: ${result.stoppedBy}` : ''));

      ChromeUtils.sendComplete(buttonId, {
        processedCount: result.exported,
        skippedCount: result.failed.length + noRoute,
        totalCount: selected.length + noRoute,
        imageFailures: result.imageFailures,
        stoppedBy: result.stoppedBy,
        limitedFrom,
        aborted
      });

      // Refused partway: nothing was downloaded, so no row keeps its mark.
      if (aborted) {
        for (const route of result.exportedRoutes) window.ChatGPTExport.setRowState(route, null);
      }
      // Where the file went: the page can't know the folder, so it names the
      // file and offers the browser's download list.
      if (result.fileName && result.exported > 0 && !aborted) {
        window.ChatGPTExport.showSavedToast({ count: result.exported, fileName: result.fileName });
      }
      // Everything exported: the same celebration as delete and archive.
      const allDone = result.exported > 0 && result.failed.length === 0 && result.imageFailures === 0
        && !noRoute && !limitedFrom && !result.stoppedBy;
      if (allDone && window.BDConfetti) window.BDConfetti.launch().catch(() => {});
      // The selection stays, so the same chats can be deleted next.
      return result;
    });
  }

  (async () => {
    try {
      await performBulkExport();
    } catch (error) {
      utils.log('error', 'Failed to execute bulk export operation:', error);
      const ChromeUtils = core.getModule('ChromeUtils');
      if (ChromeUtils && ChromeUtils.sendComplete) {
        ChromeUtils.sendComplete(buttonId, { processedCount: 0, skippedCount: 1, totalCount: 1 });
      }
      alert(t('error.bulkExport', { error: error.message }));
    }
  })();
})();
