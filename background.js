'use strict';

chrome.action.onClicked.addListener(function (tab) {
  if (!tab || !tab.id || !tab.url) return;
  if (!tab.url.startsWith('https://www.chess.com/')) return;
  chrome.scripting.executeScript({
    target: { tabId: tab.id },
    files: ['content.js']
  }).catch(function () {});
});
