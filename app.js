/* SHFT Lab Tracker — budget + barcode scanning + tag photos. No build step, no network deps. */
(function () {
  'use strict';

  var KEY = 'shft-lab-hd-trip-v2';
  var state = { budget: 500, taxRate: 13, items: [] };
  try {
    var saved = JSON.parse(localStorage.getItem(KEY));
    if (saved && Array.isArray(saved.items)) state = saved;
  } catch (e) { /* fresh start */ }

  var $ = function (id) { return document.getElementById(id); };
  var money = function (n) {
    return '$' + (Math.round(n * 100) / 100).toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  };
  var save = function () { localStorage.setItem(KEY, JSON.stringify(state)); };
  var uid = function () { return Date.now().toString(36) + Math.random().toString(36).slice(2, 7); };

  /* ---------- IndexedDB photo store ---------- */
  var dbPromise = new Promise(function (resolve, reject) {
    var req = indexedDB.open('shft-tracker', 1);
    req.onupgradeneeded = function () { req.result.createObjectStore('photos'); };
    req.onsuccess = function () { resolve(req.result); };
    req.onerror = function () { reject(req.error); };
  });
  function putPhoto(id, blob) {
    return dbPromise.then(function (db) {
      return new Promise(function (resolve, reject) {
        var tx = db.transaction('photos', 'readwrite');
        tx.objectStore('photos').put(blob, id);
        tx.oncomplete = resolve;
        tx.onerror = function () { reject(tx.error); };
      });
    });
  }
  function getPhoto(id) {
    return dbPromise.then(function (db) {
      return new Promise(function (resolve, reject) {
        var req = db.transaction('photos').objectStore('photos').get(id);
        req.onsuccess = function () { resolve(req.result || null); };
        req.onerror = function () { reject(req.error); };
      });
    });
  }
  function deletePhoto(id) {
    return dbPromise.then(function (db) {
      var tx = db.transaction('photos', 'readwrite');
      tx.objectStore('photos').delete(id);
    });
  }

  var thumbUrls = {}; // photoId -> object URL cache
  function photoUrl(id) {
    if (thumbUrls[id]) return Promise.resolve(thumbUrls[id]);
    return getPhoto(id).then(function (blob) {
      if (!blob) return null;
      thumbUrls[id] = URL.createObjectURL(blob);
      return thumbUrls[id];
    });
  }

  /* ---------- Barcode decoding (native BarcodeDetector, ZXing fallback) ---------- */
  var FORMATS = ['upc_a', 'upc_e', 'ean_13', 'ean_8', 'code_128', 'code_39', 'itf', 'qr_code'];
  var nativeDetector = null;
  if ('BarcodeDetector' in window) {
    try { nativeDetector = new window.BarcodeDetector({ formats: FORMATS }); } catch (e) { nativeDetector = null; }
  }
  function zxingReader() {
    if (typeof ZXing === 'undefined') return null;
    var hints = new Map();
    hints.set(ZXing.DecodeHintType.TRY_HARDER, true);
    return new ZXing.BrowserMultiFormatReader(hints);
  }

  // Decode a barcode from a still image blob. Resolves with the code string or null.
  function decodeFromBlob(blob) {
    var url = URL.createObjectURL(blob);
    var cleanup = function (v) { URL.revokeObjectURL(url); return v; };
    if (nativeDetector && window.createImageBitmap) {
      return createImageBitmap(blob)
        .then(function (bmp) { return nativeDetector.detect(bmp); })
        .then(function (codes) { return cleanup(codes.length ? codes[0].rawValue : null); })
        .catch(function () { return cleanup(decodeBlobWithZXing(url)); });
    }
    return Promise.resolve(decodeBlobWithZXing(url)).then(cleanup, function () { return cleanup(null); });
  }
  function decodeBlobWithZXing(url) {
    var reader = zxingReader();
    if (!reader) return null;
    return reader.decodeFromImageUrl(url)
      .then(function (result) { return result.getText(); })
      .catch(function () { return null; });
  }

  /* ---------- Live camera scanner ---------- */
  var scanState = { stream: null, timer: null, zxing: null, active: false };

  function stopScan() {
    scanState.active = false;
    if (scanState.timer) { clearInterval(scanState.timer); scanState.timer = null; }
    if (scanState.zxing) { try { scanState.zxing.reset(); } catch (e) {} scanState.zxing = null; }
    if (scanState.stream) {
      scanState.stream.getTracks().forEach(function (t) { t.stop(); });
      scanState.stream = null;
    }
    $('scanVideo').srcObject = null;
    $('scanModal').classList.add('hidden');
  }

  function onCode(raw) {
    if (!scanState.active) return;
    stopScan();
    if (navigator.vibrate) navigator.vibrate(60);
    pending.upc = raw;
    renderPending();
    toast('Scanned ' + raw);
    $('itemPrice').focus();
  }

  function startScan() {
    var video = $('scanVideo');
    var status = $('scanStatus');
    $('scanModal').classList.remove('hidden');
    status.textContent = 'Starting camera…';
    scanState.active = true;

    if (nativeDetector) {
      navigator.mediaDevices.getUserMedia({
        video: { facingMode: 'environment', width: { ideal: 1280 }, height: { ideal: 720 } },
        audio: false
      }).then(function (stream) {
        scanState.stream = stream;
        video.srcObject = stream;
        return video.play();
      }).then(function () {
        status.textContent = 'Point at the barcode…';
        scanState.timer = setInterval(function () {
          if (!scanState.active || video.readyState < 2) return;
          nativeDetector.detect(video).then(function (codes) {
            if (codes.length) onCode(codes[0].rawValue);
          }).catch(function () { /* frame not ready; keep trying */ });
        }, 200);
      }).catch(function (err) {
        stopScan();
        toast(err && err.name === 'NotAllowedError'
          ? 'Camera blocked — allow it in site settings, or use Photo instead'
          : 'Camera unavailable — use Photo instead');
      });
      return;
    }

    // ZXing fallback path (iOS Safari and older browsers)
    var reader = zxingReader();
    if (!reader) {
      stopScan();
      toast('No barcode support in this browser — use Photo instead');
      return;
    }
    scanState.zxing = reader;
    reader.decodeFromVideoDevice(undefined, video, function (result, err) {
      if (result) onCode(result.getText());
      // err fires per-frame while searching; ignore it
    }).then(function () {
      status.textContent = 'Point at the barcode…';
    }).catch(function (err) {
      stopScan();
      toast(err && err.name === 'NotAllowedError'
        ? 'Camera blocked — allow it in site settings, or use Photo instead'
        : 'Camera unavailable — use Photo instead');
    });
  }

  /* ---------- Pending capture (before "Add to cart") ---------- */
  var pending = { upc: null, photoBlob: null, photoUrlTmp: null };

  function clearPending() {
    pending.upc = null;
    if (pending.photoUrlTmp) URL.revokeObjectURL(pending.photoUrlTmp);
    pending.photoBlob = null;
    pending.photoUrlTmp = null;
    renderPending();
  }

  function renderPending() {
    var row = $('pendingRow');
    row.textContent = '';
    if (pending.photoUrlTmp) {
      var img = document.createElement('img');
      img.className = 'thumb-pending';
      img.src = pending.photoUrlTmp;
      img.alt = 'Pending tag photo';
      row.appendChild(img);
    }
    if (pending.upc) {
      var chip = document.createElement('span');
      chip.className = 'chip';
      chip.appendChild(document.createTextNode('UPC ' + pending.upc));
      var x = document.createElement('button');
      x.type = 'button';
      x.textContent = '✕';
      x.setAttribute('aria-label', 'Remove scanned code');
      x.addEventListener('click', function () { pending.upc = null; renderPending(); });
      chip.appendChild(x);
      row.appendChild(chip);
    }
  }

  /* ---------- Totals & rendering ---------- */
  function totals() {
    var sub = 0, taxable = 0;
    state.items.forEach(function (it) {
      var line = it.price * it.qty;
      sub += line;
      if (it.taxable) taxable += line;
    });
    var tax = taxable * (state.taxRate / 100);
    return { sub: sub, tax: tax, total: sub + tax };
  }

  function render() {
    var t = totals();
    var remaining = state.budget - t.total;
    $('subtotal').textContent = money(t.sub);
    $('taxAmt').textContent = money(t.tax);
    $('grandTotal').textContent = money(t.total);

    var rem = $('remaining');
    rem.textContent = (remaining < 0 ? '−' : '') + money(Math.abs(remaining));
    var pct = state.budget > 0 ? (t.total / state.budget) * 100 : 0;
    var fill = $('barFill');
    fill.style.width = Math.min(pct, 100) + '%';
    var mode = pct > 100 ? 'over' : (pct > 85 ? 'warn' : '');
    rem.className = 'remaining ' + mode;
    fill.className = 'bar-fill ' + mode;
    $('barWrap').setAttribute('aria-valuenow', String(Math.min(Math.round(pct), 100)));

    var n = state.items.length;
    $('count').textContent = n + (n === 1 ? ' item' : ' items');
    $('empty').classList.toggle('hidden', n > 0);

    var ul = $('items');
    ul.textContent = '';
    state.items.forEach(function (it, i) {
      var li = document.createElement('li');
      li.className = 'item';

      if (it.photoId) {
        var thumbBtn = document.createElement('button');
        thumbBtn.type = 'button';
        thumbBtn.className = 'thumb';
        thumbBtn.setAttribute('aria-label', 'View photo of ' + it.name);
        var img = document.createElement('img');
        img.className = 'thumb';
        img.alt = '';
        photoUrl(it.photoId).then(function (u) { if (u) img.src = u; });
        thumbBtn.appendChild(img);
        thumbBtn.addEventListener('click', function () { openViewer(it); });
        li.appendChild(thumbBtn);
      } else {
        var spacer = document.createElement('span');
        spacer.className = 'no-thumb';
        li.appendChild(spacer);
      }

      var name = document.createElement('div');
      name.className = 'name';
      name.textContent = it.name;
      if (!it.taxable) {
        var b = document.createElement('span');
        b.className = 'notax-badge';
        b.textContent = 'no tax';
        name.appendChild(b);
      }

      var meta = document.createElement('div');
      meta.className = 'meta';
      meta.textContent = it.qty + ' × ' + money(it.price) + (it.upc ? ' · ' + it.upc : '');

      var line = document.createElement('div');
      line.className = 'line-total';
      line.textContent = money(it.price * it.qty);

      var del = document.createElement('button');
      del.className = 'del';
      del.type = 'button';
      del.setAttribute('aria-label', 'Remove ' + it.name);
      del.textContent = '✕';
      del.addEventListener('click', function () {
        if (it.photoId) {
          if (thumbUrls[it.photoId]) { URL.revokeObjectURL(thumbUrls[it.photoId]); delete thumbUrls[it.photoId]; }
          deletePhoto(it.photoId);
        }
        state.items.splice(i, 1);
        save(); render();
      });

      li.appendChild(name);
      li.appendChild(meta);
      li.appendChild(line);
      li.appendChild(del);
      ul.appendChild(li);
    });
  }

  function openViewer(item) {
    photoUrl(item.photoId).then(function (u) {
      if (!u) { toast('Photo missing'); return; }
      $('viewerImg').src = u;
      var dl = $('viewerDownload');
      dl.href = u;
      dl.setAttribute('download', (item.name || 'price-tag').replace(/[^\w\- ]+/g, '').trim().replace(/\s+/g, '-') + '.jpg');
      $('viewer').classList.remove('hidden');
    });
  }

  function toast(msg) {
    var el = $('toast');
    el.textContent = msg;
    el.classList.add('show');
    clearTimeout(el._t);
    el._t = setTimeout(function () { el.classList.remove('show'); }, 2200);
  }

  /* ---------- Wiring ---------- */
  $('budget').value = state.budget || '';
  $('taxRate').value = state.taxRate;
  $('budget').addEventListener('input', function () { state.budget = parseFloat(this.value) || 0; save(); render(); });
  $('taxRate').addEventListener('input', function () { state.taxRate = parseFloat(this.value) || 0; save(); render(); });

  $('scanBtn').addEventListener('click', startScan);
  $('scanCancel').addEventListener('click', stopScan);

  $('photoBtn').addEventListener('click', function () { $('photoInput').click(); });
  $('photoInput').addEventListener('change', function () {
    var file = this.files && this.files[0];
    this.value = '';
    if (!file) return;
    if (pending.photoUrlTmp) URL.revokeObjectURL(pending.photoUrlTmp);
    pending.photoBlob = file;
    pending.photoUrlTmp = URL.createObjectURL(file);
    renderPending();
    toast('Photo attached — reading barcode…');
    decodeFromBlob(file).then(function (code) {
      if (code) {
        pending.upc = code;
        renderPending();
        toast('Found barcode ' + code);
      } else {
        toast('No barcode in photo — kept the picture anyway');
      }
    });
  });

  $('viewerClose').addEventListener('click', function () { $('viewer').classList.add('hidden'); });
  $('viewer').addEventListener('click', function (e) { if (e.target === this) this.classList.add('hidden'); });

  $('addForm').addEventListener('submit', function (e) {
    e.preventDefault();
    var name = $('itemName').value.trim();
    var price = parseFloat($('itemPrice').value);
    var qty = Math.max(1, parseInt($('itemQty').value, 10) || 1);
    if (!name || isNaN(price)) return;

    var item = {
      id: uid(), name: name, price: price, qty: qty,
      taxable: $('itemTaxable').checked,
      upc: pending.upc || null,
      photoId: null
    };
    var ready = Promise.resolve();
    if (pending.photoBlob) {
      item.photoId = item.id;
      ready = putPhoto(item.photoId, pending.photoBlob).catch(function () {
        item.photoId = null;
        toast('Could not save photo (storage full?)');
      });
    }
    ready.then(function () {
      state.items.push(item);
      save(); render();
      clearPending();
      $('itemName').value = '';
      $('itemPrice').value = '';
      $('itemQty').value = '1';
      $('itemTaxable').checked = true;
      $('itemName').focus();
      toast('Added — total ' + $('grandTotal').textContent);
    });
  });

  /* ---------- Export ---------- */
  function buildCsv() {
    var t = totals();
    var rows = [['Item', 'Qty', 'Unit Price', 'Line Total', 'Taxable', 'UPC']];
    state.items.forEach(function (it) {
      rows.push([
        '"' + it.name.replace(/"/g, '""') + '"',
        it.qty, it.price.toFixed(2), (it.price * it.qty).toFixed(2),
        it.taxable ? 'Y' : 'N',
        it.upc ? '"' + it.upc + '"' : ''
      ]);
    });
    rows.push([]);
    rows.push(['Subtotal', '', '', t.sub.toFixed(2)]);
    rows.push(['Tax (' + state.taxRate + '%)', '', '', t.tax.toFixed(2)]);
    rows.push(['Total', '', '', t.total.toFixed(2)]);
    rows.push(['Budget', '', '', state.budget.toFixed(2)]);
    return rows.map(function (r) { return r.join(','); }).join('\n');
  }

  $('copyCsv').addEventListener('click', function () {
    var csv = buildCsv();
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(csv).then(
        function () { toast('CSV copied to clipboard'); },
        function () { toast('Copy failed — use Download CSV'); }
      );
    } else {
      toast('Clipboard unavailable — use Download CSV');
    }
  });

  $('downloadCsv').addEventListener('click', function () {
    var blob = new Blob([buildCsv()], { type: 'text/csv' });
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url;
    a.download = 'shft-lab-trip.csv';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 5000);
  });

  $('clearAll').addEventListener('click', function () {
    if (state.items.length && !confirm('Clear all ' + state.items.length + ' items from this trip?')) return;
    state.items.forEach(function (it) { if (it.photoId) deletePhoto(it.photoId); });
    Object.keys(thumbUrls).forEach(function (k) { URL.revokeObjectURL(thumbUrls[k]); });
    thumbUrls = {};
    state.items = [];
    save(); render();
    toast('Trip cleared');
  });

  /* ---------- PWA ---------- */
  if ('serviceWorker' in navigator) {
    window.addEventListener('load', function () {
      navigator.serviceWorker.register('./sw.js').catch(function () { /* offline mode just won't cache */ });
    });
  }
  // Ask the browser to keep IndexedDB photos around
  if (navigator.storage && navigator.storage.persist) navigator.storage.persist();

  render();
})();
