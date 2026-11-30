    'use strict';

    // Heart de esta instalación: cualquier llamada heart-scoped lo usa.
    localStorage.setItem('heart_id', 'atscv');

    // Billetera de ESTE panel: wallet.js agrega ?heart= (balance/movements)
    // y body.heart (crear la orden) solo cuando esta global existe — el SPA
    // principal no la define y queda exactamente igual que hoy. Se fija aquí,
    // en el arranque, para que ya esté lista ANTES de que abrir Billetera
    // dispare el import('../wallet.js') de showPanel.
    window.WALLET_HEART = 'atscv';

    // Silent session renewal: the access token lasts access_ttl_minutes (30)
    // but the httpOnly refresh cookie lasts refresh_ttl_days (30). When any
    // request comes back 401, rotate the session once via /auth/refresh and
    // retry it — the user never sees the gate mid-work.
    (function () {
      const rawFetch = window.fetch.bind(window);
      let refreshing = null;
      window.fetch = function (input, init) {
        return rawFetch(input, init).then((res) => {
          if (res.status !== 401) return res;
          const url = typeof input === 'string' ? input : (input && input.url) || '';
          if (url.includes('/auth/refresh') || url.includes('/auth/verify') || url.includes('/auth/logout')) return res;
          if (!refreshing) {
            // Rotate with the ORIGINAL session scope: forward aj:remember
            // ONLY when the landing login form saved it ('1' → persistent,
            // '0' → session-scope). When absent (e.g., the cookie came from
            // a magic-link login on another flow/device) send NO body, so
            // the backend keeps its persistent default instead of
            // downgrading a remembered session.
            let rememberFlag = null;
            try {
              rememberFlag = localStorage.getItem('aj:remember');
            } catch (_) { /* storage unavailable: inherit backend default */ }
            const refreshInit = {
              method: 'POST',
              credentials: 'include',
              headers: { 'Accept': 'application/json' }
            };
            if (rememberFlag === '1' || rememberFlag === '0') {
              refreshInit.headers['Content-Type'] = 'application/json';
              refreshInit.body = JSON.stringify({ remember: rememberFlag === '1' });
            }
            refreshing = rawFetch(window.API('/auth/refresh'), refreshInit)
              .then((r) => (r.ok ? r.json() : null))
              .then((d) => {
                refreshing = null;
                if (d && d.success && d.data && d.data.access_token) {
                  localStorage.setItem('jwt', d.data.access_token);
                  return true;
                }
                return false;
              })
              .catch(() => { refreshing = null; return false; });
          }
          return refreshing.then((ok) => {
            if (!ok) return res;
            // El reintento lleva el token NUEVO: el init original puede traer
            // el Authorization viejo (o vacío) que el backend ya rechazó, y
            // reenviarlo convertiría el 401 en un fallo visible.
            const token = localStorage.getItem('jwt') || '';
            const nextInit = Object.assign({}, init || {});
            const headers = new Headers((init && init.headers) || {});
            if (token) {
              headers.set('Authorization', `Bearer ${token}`);
            } else {
              headers.delete('Authorization');
            }
            nextInit.headers = headers;
            return rawFetch(input, nextInit);
          });
        });
      };
    })();

    const $ = (id) => document.getElementById(id);
    const state = { balance: null, analyses: [], user: null };

    // Retorno de Flow: el servidor vuelve con ?pago=<estado>&orden=<id>&monto=<CLP>.
    // Se consume una sola vez al cargar; el módulo de billetera se encarga
    // del texto final, la confirmación en vivo y el refresco del saldo.
    function readPaymentReturn() {
      const params = new URLSearchParams(window.location.search);

      if (!params.has('pago')) return null;

      const rawAmount = (params.get('monto') || '').trim();
      const parsedAmount = rawAmount === '' ? NaN : Number(rawAmount);
      const rawOrderId = (params.get('orden') || '').trim();

      return {
        state: params.get('pago') || 'unknown',
        amount: Number.isFinite(parsedAmount) ? parsedAmount : null,
        orderId: rawOrderId !== '' ? rawOrderId : null,
      };
    }

    function clearPaymentReturnQuery() {
      const url = new URL(window.location.href);
      const hasPaymentParams = ['pago', 'orden', 'monto'].some((key) => url.searchParams.has(key));

      if (!hasPaymentParams) return;

      url.search = '';
      url.hash = '#billetera';

      try {
        window.history.replaceState(null, '', url.pathname + url.hash);
      } catch (_) {
        // Si el navegador bloquea replaceState, el aviso igual queda visible.
      }
    }

    function showGatePaymentReturn() {
      const notice = $('gate-payment-notice');

      if (notice) notice.classList.remove('hidden');
    }

    const paymentReturn = readPaymentReturn();

    if (paymentReturn) clearPaymentReturnQuery();

    // El header Authorization SOLO viaja si hay token: mandar "Bearer "
    // (vacío) o un token caducado hace que el backend descarte la sesión y
    // responda 401, aunque la cookie httpOnly del login siga viva. La cookie
    // es la credencial principal; el Bearer es el acceso corto.
    const authHeaders = () => {
      const token = localStorage.getItem('jwt') || '';
      const headers = { 'Content-Type': 'application/json' };
      if (token) headers.Authorization = `Bearer ${token}`;
      return headers;
    };

    const fmt = (n) => `${n} crédito${n === 1 ? '' : 's'}`;

    function showError(msg) {
      const el = $('error');
      el.textContent = msg;
      el.classList.remove('hidden');
    }
    function hideError() { $('error').classList.add('hidden'); }

    // ---- Verificación de correo pendiente (regla del umbral de bonus) ----
    // Cuando el backend responde EMAIL_REVERIFY_REQUIRED, la cuenta está
    // en pausa. Mostramos el aviso con su botón de reenvío: la persona
    // entiende qué pasa y puede pedir otro enlace sin perder nada.
    function showVerifyBox(message) {
      const box = $('verify-box');
      if (!box) return;
      if (message) $('verify-text').textContent = message;
      // The box ships with the HTML `hidden` attribute: removing only the
      // Tailwind class is not enough (the attribute alone keeps it hidden).
      box.hidden = false;
      box.classList.remove('hidden');
    }
    function hideVerifyBox() {
      const box = $('verify-box');
      if (!box) return;
      box.hidden = true;
      box.classList.add('hidden');
    }

    $('verify-resend')?.addEventListener('click', async () => {
      const btn = $('verify-resend');
      if (btn) {
        btn.disabled = true;
        btn.textContent = 'Enviando…';
      }
      try {
        const r = await fetch(window.API('/auth/reverify/resend'), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...authHeaders() },
          credentials: 'include',
          body: JSON.stringify({ heart: 'atscv' }),
        });
        const d = await r.json().catch(() => ({}));
        const msg = (d && d.data && d.data.message)
          || 'Te enviamos un enlace nuevo a tu correo. Vence en 60 minutos.';
        $('verify-text').textContent = msg;
        showVerifyBox(msg);
      } catch (_) {
        $('verify-text').textContent = 'No pudimos enviar el enlace ahora. Revisa tu conexión e inténtalo de nuevo.';
        showVerifyBox();
      } finally {
        if (btn) {
          btn.disabled = false;
          btn.textContent = 'Reenviar el enlace de verificación';
        }
      }
    });

    function setBalance(n) {
      if (typeof n !== 'number') return;
      state.balance = n;
      syncBalanceDisplays(fmt(n));
    }

    // ---- Boot: auth + balance + historial ----
    (async function boot() {
      try {
        // El panel pide SU corazón para mostrar el saldo que de verdad se
        // gasta aquí. Si el corazón no responde, cae a la sesión general: la
        // entrada nunca se bloquea por eso.
        let me = await fetch(window.API('/auth/me?heart=atscv'), { credentials: 'include' });
        if (!me.ok) {
          me = await fetch(window.API('/auth/me'), { credentials: 'include' });
        }
        if (!me.ok) throw new Error('unauthorized');
        const meData = await me.json();
        const payload = meData && meData.data ? meData.data : {};
        const profile = (payload && payload.user) || payload; // usuario real (nombre/avatar)
        const balance = typeof payload.balance === 'number' ? payload.balance : null;
        // Convención del panel: state.user lleva el payload {user, balance}
        // (list-sources lee state.user.user.id para el owner de cada fuente).
        state.user = payload;
        if (balance !== null) setBalance(balance);
        $('gate').classList.add('hidden');
        $('app').classList.remove('hidden');
        // Primera entrada al panel: la landing usa esta bandera para enviar
        // directo a quien ya tiene cuenta y nunca ha entrado al panel.
        try { localStorage.setItem('aj:primer-acceso-panel', '1'); } catch (_) { /* no crítico */ }
        // reseller-system: la pestaña "Gestión vendedor" solo existe para
        // cuentas con role='vendedor' — el servidor decide, nunca el cliente.
        syncGestionVendedorNav(profile.role === 'vendedor');
        // Menú de usuario: el avatar se pinta aquí y se repinta cuando el
        // perfil cambia de nombre o de foto (sin recargar la página).
        renderHeaderAvatar();
        // Barra + mensajes internos: mismos módulos que el SPA principal.
        import('../notifications.js?v=7').then(function (m) {
          if (m.refreshUnreadBadge) {
            m.refreshUnreadBadge();
          }
        }).catch(function () { /* la burbuja no es crítica: silencioso */ });
        await loadHistory();
        // Deep link de notificación manda: si el hash trae un informe válido
        // se abre ESE (y expandido); si no, el auto-open de novedades sigue
        // exactamente como hasta hoy. El resultado decide también si
        // restoreLastPanel (abajo) pisa o respeta el panel elegido.
        let deepLinkedInforme = openInformeFromHash();
        if (!deepLinkedInforme) autoOpenLatestInforme(); // Informe NUEVO desde la última visita: abierto de una.
        ensureChatPanel(); // Chat IA montado al cargar (entrega informe → chat).
        resumeActiveAnalysis(); // Job en curso desde una visita anterior: retomarlo.
        resumeActiveCapture(); // Captura de contenido en curso: retomarla igual.
        loadCaptureMeta();
        renderSourceList(); // Fuentes del RAG: sitios, informes y adjuntos.
        if (paymentReturn) {
          // El retorno del pago manda sobre el panel recordado: la persona
          // aterriza en Billetera y ve el resultado del pago.
          showPanel('billetera', { paymentReturn: paymentReturn });
        } else if (!deepLinkedInforme) {
          restoreLastPanel(profile.role); // Panel persistente: reabrir la última vista visitada (cede ante el deep link).
        }
      } catch (err) {
        // Sesión no válida o recurso caído: se muestra la puerta de entrada,
        // nunca un panel a medias sin datos.
        console.warn('[ley-datos] boot sin sesión válida:', err);
        $('gate').classList.remove('hidden');
        $('app').classList.add('hidden');
        $('panel-billetera').classList.add('hidden');
        $('panel-notificaciones').classList.add('hidden');
        $('panel-conversaciones').classList.add('hidden');
        $('panel-uso').classList.add('hidden');
        $('panel-perfil').classList.add('hidden');
        $('panel-gestion-vendedor').classList.add('hidden');
        syncGestionVendedorNav(false);

        if (paymentReturn) {
          // Sin sesión no se abre Billetera ni se pide el saldo: se explica
          // el bloqueo y se ofrece un enlace claro para iniciar sesión.
          showGatePaymentReturn();
        }
      }
    })();

    // ---- Tarjetas plegables: recuerdan si quedaron abiertas ----
    // data-open-key sigue el mismo contrato que ld_global_embed_open (caja
    // del código de inserción global): el estado se guarda al plegar o
    // desplegar y se restaura al cargar. El evento 'toggle' NO burbujea,
    // por eso el listener vive en fase de captura sobre document.
    document.addEventListener('toggle', function (e) {
      const card = e.target;
      if (!card || !card.matches || !card.matches('details[data-open-key]')) return;
      const chevron = card.querySelector('[data-chevron]');
      if (chevron) chevron.style.transform = card.open ? 'rotate(180deg)' : '';
      try { localStorage.setItem(card.getAttribute('data-open-key'), card.open ? '1' : '0'); } catch (_) { /* almacenamiento bloqueado: no crítico */ }
    }, true);
    document.querySelectorAll('details[data-open-key]').forEach(function (card) {
      let open = false;
      try { open = localStorage.getItem(card.getAttribute('data-open-key')) === '1'; } catch (_) { /* sin historial: arranca cerrada */ }
      card.open = open; // el toggle deja el chevron en su lugar
    });

    // ---- Barra de navegación: Inicio / Documentos / Billetera ----
    // Mismo contrato que el SPA principal: pills .nav-item cuyo estado activo
    // copia las clases que app.js alterna (bg-brand-600/text-white/shadow-sm).
    // Documentos es un link plano al chat principal (/): reuso, no port.
    // R1.5 (nice-to-have): si el perfil ya guardó un RUT personal y el campo
    // de la factura está vacío, se deja pre-escrito SOLO en la primera
    // apertura de la billetera de esta carga de página (nunca pisa algo que
    // la persona haya escrito). Es una simple lectura de state + asignación
    // de value: la lógica de wallet.js no se toca.
    let topupRutPrefilled = false;
    function prefillTopupRutOnce() {
      if (topupRutPrefilled) return;
      topupRutPrefilled = true;
      const field = $('topup-rut');
      const rut = ((perfilUser() || {}).rut) || '';
      if (field && rut && !field.value) field.value = rut;
    }

    function showPanel(name, options) {
      const walletActive = name === 'billetera';
      const notifActive = name === 'notificaciones';
      const convActive = name === 'conversaciones';
      const usoActive = name === 'uso';
      const perfilActive = name === 'perfil';
      const gestionActive = name === 'gestion-vendedor';
      $('app').classList.toggle('hidden', walletActive || notifActive || convActive || usoActive || perfilActive || gestionActive);
      $('panel-billetera').classList.toggle('hidden', !walletActive);
      $('panel-notificaciones').classList.toggle('hidden', !notifActive);
      $('panel-conversaciones').classList.toggle('hidden', !convActive);
      $('panel-uso').classList.toggle('hidden', !usoActive);
      $('panel-perfil').classList.toggle('hidden', !perfilActive);
      $('panel-gestion-vendedor').classList.toggle('hidden', !gestionActive);

      document.querySelectorAll('.nav-item[data-panel]').forEach(function (button) {
        const active = button.dataset.panel === name;
        button.classList.toggle('bg-brand-600', active);
        button.classList.toggle('text-white', active);
        button.classList.toggle('shadow-sm', active);
        button.classList.toggle('text-slate-600', !active);
        button.classList.toggle('hover:bg-brand-50', !active);
        button.classList.toggle('hover:text-brand-700', !active);
      });
      if (walletActive) {
        prefillTopupRutOnce(); // R1.5: profile identity value (RUT format) → invoice buyer RUT, first open only
        // Misma entrada que app.js: initWallet (cablea una sola vez) +
        // refreshWallet (resetea paginación y recarga los 4 recursos).
        const paymentDetails = options && options.paymentReturn;

        import('../wallet.js?v=7').then(function (m) {
          if (m.initWallet) {
            m.initWallet();
          }
          if (paymentDetails && m.handlePaymentReturn) {
            // Esta ruta se abre después de validar la sesión en el boot.
            // El retorno muestra primero el resultado y después refresca el
            // saldo con el mismo loader que usa la billetera normalmente.
            m.handlePaymentReturn(paymentDetails.state, {
              amount: paymentDetails.amount,
              orderId: paymentDetails.orderId,
              sessionAvailable: true,
            });
          } else if (m.refreshWallet) {
            m.refreshWallet();
          }
        }).catch(function (e) {
          showError('No pudimos cargar tu billetera: ' + (e && e.message || e));
        });
      }
      if (notifActive) {
        import('../notifications.js?v=7').then(function (m) {
          if (m.initNotifications) {
            m.initNotifications();
          }
          if (m.refreshNotifications) {
            m.refreshNotifications();
          }
          // Al abrir la burbuja: TODO se marca como leido. La marca roja
          // desaparece hasta que llegue un mensaje NUEVO.
          fetch(window.API('/notifications/read-all?heart=') + encodeURIComponent(localStorage.getItem('heart_id') || 'atscv'), {
            method: 'POST',
            headers: authHeaders(),
            credentials: 'include'
          }).then(function (r) { return r.ok; }).catch(function () { return false; }).then(function (ok) {
            if (ok && m.refreshUnreadBadge) m.refreshUnreadBadge();
          });
        }).catch(function (e) {
          console.error('notifications load failed:', e);
        });
      }
      if (convActive) {
        visitorConvOffset = 0; // fresh page 1 every time the panel opens
        loadVisitorConversations();
      }
      if (usoActive) {
        // El resumen y los gráficos cargan cuando el panel YA es visible:
        // las medidas de los <canvas> dependen del contenedor visible.
        import('../uso.js?v=1').then(function (m) {
          if (m.initUso) {
            m.initUso();
          }
          if (m.refreshUso) {
            m.refreshUso();
          }
        }).catch(function (e) {
          console.error('uso load failed:', e);
        });
      }
      if (gestionActive) {
        loadGestionVendedor(); // lazy: los referidos se leen al abrir el panel
      }
      if (perfilActive) {
        initPerfilPanel(); // cablea una sola vez: guardar nombre + foto
        populatePerfilPanel(); // refresca nombre, correo y círculo en cada apertura
        initPasswordCard(); // R1: cablea una sola vez el cambio de contraseña
        populatePasswordCard(); // R1: estado de la contraseña + datos de la cuenta
      }
      // Panel persistente: guardar la vista activa para reabrirla tras una
      // recarga del navegador (mismo estilo de llaves ld_* del panel).
      try { localStorage.setItem('ld_active_panel', name); } catch (_) { /* almacenamiento lleno/bloqueado: no crítico */ }
    }

    // Panel persistente: tras una recarga reabrir la última vista visitada
    // en lugar de volver siempre a Inicio. Solo paneles top-level (los
    // valores ajenos o viejos caen a la vista principal). "gestion-vendedor"
    // es vendedor-only: si el rol no corresponde, vuelve a la vista
    // principal. showPanel ya corre los loaders de cada panel, así que el
    // restore trae los datos igual que una navegación normal.
    function restoreLastPanel(role) {
      let stored;
      try { stored = localStorage.getItem('ld_active_panel'); } catch (_) { stored = null; }
      const restorable = ['billetera', 'notificaciones', 'conversaciones', 'uso', 'perfil', 'gestion-vendedor'];
      if (restorable.indexOf(stored) === -1) return; // 'inicio' u otro: vista principal
      if (stored === 'gestion-vendedor' && role !== 'vendedor') return;
      showPanel(stored);
    }

    // Badge de notificaciones EN VIVO: consulta el contador cada 20s para
    // que un mensaje nuevo pinte la marca roja sin recargar la página.
    (function startUnreadPolling() {
      let pollModule = null;
      function tick() {
        if (document.getElementById('gate') && !document.getElementById('gate').classList.contains('hidden')) return;
        if (document.getElementById('app').classList.contains('hidden')) return;
        const run = (m) => { if (m && m.refreshUnreadBadge) m.refreshUnreadBadge(); };
        if (pollModule) { run(pollModule); return; }
        import('../notifications.js?v=7').then(function (m) {
          pollModule = m;
          run(m);
        }).catch(function () { /* silencio: el badge no es crítico */ });
      }
      tick();
      setInterval(tick, 20000);
    })();

    document.querySelectorAll('.nav-item[data-panel]').forEach(function (button) {
      button.addEventListener('click', function () {
        showPanel(button.dataset.panel);
      });
    });

    // El botón "Recargar créditos" de la sección Recarga abre la vista
    // Billetera DE ESTE panel (el formulario de top-up vive aquí); antes
    // apuntaba a /index.html#/wallet, una ruta hash que el SPA principal
    // no maneja (página errónea).
    const recargaOpenWallet = document.getElementById('recarga-open-wallet');
    if (recargaOpenWallet) {
      recargaOpenWallet.addEventListener('click', function () {
        showPanel('billetera');
      });
    }

    // ---- Saldo visible ----
    // wallet.js pinta el saldo que lee de /credits/balance, que responde con
    // la wallet del heart del ENTORNO (ruta inmutable, sin heart). En este
    // panel el heart activo es atscv: el setBalance del boot lee
    // /auth/me?heart= y lo espeja en la tarjeta "Saldo" de la vista
    // Billetera, para que esa vista muestre el dato heart-correcto. (El
    // guard que antes sostenía el chip del header ya no existe: ese chip
    // salió del header.)
    function syncBalanceDisplays(text) {
      const card = $('wallet-balance');
      if (card) {
        card.textContent = text;
      }
      // El header lleva el saldo siempre a la vista: es el número que la
      // persona mira antes de analysisar o generar un documento. Va el
      // número pelado (la etiqueta "créditos" la trae el badge).
      const header = $('header-balance');
      if (header) {
        header.textContent = typeof state.balance === 'number' ? String(state.balance) : '—';
      }
    }

    // Tras una recarga, wallet.js repinta su saldo con la wallet del heart
    // del ENTORNO; aquí re-consultamos la fuente heart-correcta (/auth/me)
    // y refrescamos state + la tarjeta de la vista Billetera.
    document.addEventListener('wallet:balance-updated', function (evento) {
      // Un saldoDirecto viene del propio API que acaba de cobrar (el
      // analizador de CV): se pinta al instante, sin ida y vuelta.
      const directo = evento && evento.detail && typeof evento.detail.balance === 'number'
        ? evento.detail.balance
        : null;
      if (directo !== null) {
        setBalance(directo);
        return;
      }
      fetch(window.API('/auth/me?heart=atscv'), { credentials: 'include' })
        .then(function (r) { return r.ok ? r.json() : null; })
        .then(function (d) {
          const payload = d && d.data ? d.data : null;
          const n = payload && typeof payload.balance === 'number' ? payload.balance : null;
          if (n !== null) {
            setBalance(n);
          }
        })
        .catch(function () { /* sin conexión: se mantiene el valor actual */ });
    });

    // ---- Cotizar (server quote, sin cobro) ----
    $('quote-btn').addEventListener('click', async () => {
      hideError();
      const url = $('url-input').value.trim();
      if (!url) { showError('Entrega una URL para cotizar.'); return; }
      $('quote-btn').disabled = true;
      try {
        const r = await fetch(window.API('/analyzer/analyze'), {
          method: 'POST',
          headers: authHeaders(),
          credentials: 'include',
          body: JSON.stringify({ url, quote: true, operationId: 'ld_quote_' + Date.now() })
        });
        const d = await r.json();
        if (!d.success || !d.pricing) { showError(d.error || 'No pudimos cotizar el análisis.'); return; }
        const p = d.pricing;
        $('quote-total').textContent = `Costo de este análisis: ${fmt(p.total_credits)}`;
        $('quote-detail').textContent =
          `Base: ${fmt(p.base_credits)} · Contenido: ${p.chars.toLocaleString('es-CL')} caracteres `
          + `≈ ${p.tokens.toLocaleString('es-CL')} tokens → ${fmt(p.token_credits)}`;
        $('quote-box').classList.remove('hidden');
        $('analyze-btn').disabled = false;
        $('ingest-btn').disabled = false;
      } catch (e) {
        showError('Error al cotizar: ' + e.message);
      } finally {
        $('quote-btn').disabled = false;
      }
    });

    // ---- Capturar contenido (ingest a RAG, sin informe) ----
    // Módulo independiente (app/Content/SiteContentIngest): descarga la
    // página, extrae 10 capas, deja el texto ordenado en el RAG del heart y
    // devuelve un digest para revisión visual TEMPORAL en el chat (la
    // conversación NO se persiste: solo el RAG guarda la información).
    $('ingest-btn').addEventListener('click', async () => {
      hideError();
      const url = $('url-input').value.trim();
      if (!url) { showError('Entrega una URL para capturar su contenido.'); return; }
      const btn = $('ingest-btn');
      btn.disabled = true;
      btn.textContent = 'Capturando…';
      const opId = 'wci_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
      rememberActiveCapture(url, opId); // sobrevive refresh, igual que Analizar
      showCaptureBox('Estamos capturando el contenido de ' + hostFromUrl(url) + ', navegando sus páginas. No necesitas recargar ni hacer nada más.');
      try {
        const r = await fetch(window.API('/content/ingest'), {
          method: 'POST',
          headers: authHeaders(),
          credentials: 'include',
          body: JSON.stringify({
            url,
            heart: 'atscv',
            operationId: opId,
            // La captura alimenta SIEMPRE el RAG de la cuenta que sirve el
            // chat de burbuja (su heart y su usuario): es la data que ese
            // chat consulta.
            context: 'corporate'
          })
        });
        const d = await r.json();
        clearActiveCapture();
        hideCaptureBox();
        if (r.status === 402) { showError(d.error || 'Saldo insuficiente para capturar el contenido.'); return; }
        if (d.code === 'EMAIL_REVERIFY_REQUIRED') {
          // El detalle vive en el banner (con su botón de reenvío); la línea
          // de error solo apunta, para no repetir el mismo texto dos veces.
          showError('Acción en pausa: necesitamos confirmar tu correo.'); showVerifyBox(d.error); return;
        }
        if (!d.success) { showError(d.error || 'No pudimos capturar el contenido del sitio.'); return; }

        // Entrega temporal en el chat: contenido COMPLETO del scrape
        // formateado en Markdown (el mismo texto ordenado que quedó en el
        // RAG), con el costo al final. Burbujas locales, sin turno server-side.
        const w = await ensureChatPanel();
        if (w) {
          w.addMessage('user', 'Capturar contenido del sitio: ' + url);
          const md = typeof d.markdown === 'string' && d.markdown.length > 0 ? d.markdown : d.digest;
          const tail = (typeof d.markdown === 'string' && d.markdown_truncated
            ? '\n\n*(Vista truncada: el RAG guarda el texto completo.)*\n\n' : '\n\n')
            + 'Guardé este contenido en tu RAG (' + d.chunks + ' fragmentos, '
            + Number(d.chars).toLocaleString('es-CL') + ' caracteres). Ya puedes preguntarme sobre él aquí.\n'
            + 'Costo: ' + fmt(d.credits_charged) + ' (base ' + fmt(d.pricing.base_credits)
            + ' + contenido ' + fmt(d.pricing.token_credits) + ').';
          w.addMessage('assistant', md + tail);
        }
        if (typeof d.new_balance === 'number') setBalance(d.new_balance);

        // Registrar en la lista + instructivo abierto al instante
        const item = {
          url, host: hostFromUrl(url),
          title: d.title || '',
          source_id: d.source_id || '',
          snippet_heart: d.snippet ? d.snippet.heart : '',
          snippet_owner: d.snippet ? d.snippet.owner_id : '',
          ts: Date.now()
        };
        addCapturedSite({ source_id: d.source_id, markdown: d.markdown || '', snippet_heart: d.snippet ? d.snippet.heart : '', snippet_owner: d.snippet ? d.snippet.owner_id : '' });
        const list = $('capture-list');
        if (list && list.firstElementChild) {
          const first = list.firstElementChild;
          first.scrollIntoView({ behavior: 'smooth', block: 'center' });
        }
      } catch (e) {
        clearActiveCapture();
        hideCaptureBox();
        showError('Error al capturar: ' + e.message);
      } finally {
        btn.disabled = false;
        btn.textContent = 'Capturar contenido';
      }
    });

    // ---- Analizar (cola asíncrona: submit + poll) ----
    // El cobro ocurre SOLO cuando el bot reporta el resultado (endpoint
    // complete): si no responde, el usuario nunca paga.
    const POLL_INTERVAL_MS = 4000;
    const POLL_MAX_ATTEMPTS = 150; // ~10 minutos; después, aviso empático.

    $('analyze-btn').addEventListener('click', async () => {
      hideError();
      $('result').classList.add('hidden');
      $('quote-box').classList.add('hidden');
      const url = $('url-input').value.trim();
      if (!url) { showError('Entrega una URL para analizar.'); return; }
      const btn = $('analyze-btn');
      btn.disabled = true;
      btn.textContent = 'Enviando…';
      try {
        const r = await fetch(window.API('/analyzer/jobs'), {
          method: 'POST',
          headers: authHeaders(),
          credentials: 'include',
          body: JSON.stringify({ url, operationId: 'ld_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8) })
        });
        const d = await r.json();
        if (!d.success) {
          showError(d.code === 'EMAIL_REVERIFY_REQUIRED'
            ? 'Acción en pausa: necesitamos confirmar tu correo.'
            : (d.error || 'No pudimos recibir tu solicitud.'));
          if (d.code === 'EMAIL_REVERIFY_REQUIRED') showVerifyBox(d.error);
          btn.disabled = false;
          btn.textContent = 'Analizar';
          return;
        }
        hideVerifyBox();
        btn.textContent = 'Analizando…';
        rememberActiveAnalysis(d.operation_id, url);
        await pollStatus(d.operation_id, url);
      } catch (e) {
        showError('Error al enviar la solicitud: ' + e.message);
        btn.disabled = false;
        btn.textContent = 'Analizar';
      }
    });

    // Renderiza el resultado: informe HTML enriquecido cuando el servidor
    // entrega answer_html (generado y escapado server-side por el renderer);
    // texto plano como fallback. El answer crudo NUNCA pasa por innerHTML
    // (solo textContent): solo el HTML de confianza del InformeRenderer.
    function showResult(a) {
      const html = typeof a.answer_html === 'string' ? a.answer_html.trim() : '';
      const htmlBox = $('result-html');
      const textBox = $('result-text');
      if (html) {
        htmlBox.innerHTML = html;
        htmlBox.classList.remove('hidden');
        textBox.classList.add('hidden');
      } else {
        htmlBox.innerHTML = '';
        htmlBox.classList.add('hidden');
        textBox.textContent = a.answer || '(sin contenido)';
        textBox.classList.remove('hidden');
      }
    }

    // ---- Chat IA (informe → chat) ----
    // El widget se monta una vez al cargar; cada entrega adopta la
    // conversación grabada server-side (setConversationId) para que los
    // siguientes turnos del usuario la continúen con el informe como
    // historia del cerebro.
    let chatWidgetPromise = null;
    let chatWidget = null;
    let vozHabilitada = false; // switch de lectura de voz (control de pago por locución)

    function ensureChatPanel() {
      if (!chatWidgetPromise) {
        chatWidgetPromise = import('../chat-widget.js?v=15')
          .then((m) => m.mountChat(document.getElementById('chat-panel'), {
            title: 'CV ATS Match',
            placeholder: 'Pregúntame sobre el informe…',
            welcomeMessage: 'Hola: aquí puedes conversar sobre tu caso laboral con citas del Código del Trabajo y leyes vigentes (BCN).',
            // Dev-only heart switch (honored in development): scopes the
            // RAG context of every message to the ley_datos heart.
            extraBody: { heart: 'atscv' },
            // Contexto del informe: con el interruptor activo, cada mensaje
            // lleva el informe del análisis pegado al frente.
            contextProvider: mensajeConContexto,
            // Avatar de las burbujas del usuario (mismo contrato que el SPA
            // principal): el widget lo pinta en cada mensaje user.
            // state.user lleva el payload {user, balance}: el widget necesita
            // el usuario real para pintar las iniciales/avatar de cada burbuja.
            getUser: () => (state.user && state.user.user) || state.user || null,
            // El chat avisa cuando la cuenta está en pausa por verificación:
            // la caja muestra el aviso y el botón para reenviar el enlace.
            onError: (info) => {
              if (info && info.code === 'EMAIL_REVERIFY_REQUIRED') {
                showVerifyBox(info.message);
              }
            },
            // Notifica cuando el widget cambia de conversación (setConversationId / loadConversation)
            onConversationChange: (conversationId) => {
              marcaConversacionActiva(conversationId);
            },
          }))
          .then((w) => {
            chatWidget = w;
            // Aplica el estado actual del switch de voz al widget recién montado.
            if (w && typeof w.setTtsAuto === 'function') w.setTtsAuto(vozHabilitada);
            return w;
          })
          .catch((e) => {
            console.error('chat mount failed:', e);
            chatWidgetPromise = null; // permite reintentar en la próxima entrega
            return null;
          });
      }
      return chatWidgetPromise;
    }

    // ---- Multi-chat: lista de conversaciones y cambio de hilo ----

    function chatAuthHeaders() {
      const token = localStorage.getItem('jwt') || '';
      const headers = { 'Content-Type': 'application/json' };
      if (token) headers.Authorization = `Bearer ${token}`;
      return headers;
    }

    function $chat(id) { return document.getElementById(id); }

    function listaConversacionesVacia() {
      const v = $chat('chat-conversaciones-vacio');
      const items = $chat('chat-conversaciones-items');
      if (v && items) v.hidden = items.children.length > 0;
    }

    function renderConversacionItem(conv) {
      const li = document.createElement('li');
      li.className =
        'flex items-center gap-2 rounded-lg border px-3 py-2 text-sm transition ' +
        'border-slate-200 bg-slate-50 text-slate-700 hover:border-blue-300 hover:bg-blue-50 cursor-pointer group';
      li.setAttribute('role', 'button');
      li.setAttribute('tabindex', '0');
      li.dataset.id = conv.id;

      const badge = document.createElement('span');
      badge.className = 'shrink-0 rounded-full bg-slate-200 px-1.5 py-0.5 text-[10px] font-medium text-slate-600';
      badge.textContent = conv.message_count || 0;

      const body = document.createElement('div');
      body.className = 'min-w-0 flex-1';

      const title = document.createElement('div');
      title.className = 'truncate text-sm font-medium text-slate-800 group-hover:text-brand-700';
      title.textContent = conv.title || '(sin título)';

      const fecha = document.createElement('div');
      fecha.className = 'truncate text-[10px] text-slate-400';
      const f = conv.last_activity_at || conv.created_at;
      fecha.textContent = f ? new Date(f).toLocaleString('es-CL', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : '';

      body.append(title, fecha);
      li.append(body, badge);

      li.addEventListener('click', () => {
        if (!chatWidget) return;
        marcaConversacionActiva(conv.id);
        chatWidget.loadConversation(conv.id);
      });
      li.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          li.click();
        }
      });

      return li;
    }

    function marcaConversacionActiva(id) {
      $chat('chat-conversaciones-items').querySelectorAll('li').forEach((li) => {
        const activo = li.dataset.id === id;
        if (activo) {
          li.classList.remove('bg-slate-50', 'border-slate-200');
          li.classList.add('bg-brand-50', 'border-brand-200');
        } else {
          li.classList.remove('bg-brand-50', 'border-brand-200');
          li.classList.add('bg-slate-50', 'border-slate-200');
        }
      });
    }

    async function loadConversaciones() {
      if (!state.user) return; // sin sesión, no hay conversaciones
      try {
        // El endpoint resuelve el heart por query param (HeartResolver usa
        // $request->query('heart')): sin él devuelve las conversaciones del
        // heart 'default' y la lista sale vacía en atscv.
        const res = await fetch('/conversations?limit=20&heart=' + encodeURIComponent('atscv'), {
          headers: chatAuthHeaders(),
          credentials: 'include',
        });
        if (!res.ok) return;
        const data = await res.json();
        const lista = data && data.data && Array.isArray(data.data.conversations) ? data.data.conversations : [];
        const ul = $chat('chat-conversaciones-items');
        ul.innerHTML = '';
        for (const conv of lista) {
          ul.appendChild(renderConversacionItem(conv));
        }
        listaConversacionesVacia();

        // Si hay una conversación activa guardada, marcarla
        const activa = chatWidget ? chatWidget.conversationId : null;
        if (activa) marcaConversacionActiva(activa);
      } catch (err) {
        console.error('[MultiChat] loadConversaciones failed:', err);
      }
    }

    async function crearNuevaConversacion() {
      if (!chatWidget) return;
      chatWidget.newConversation();
      marcaConversacionActiva(null);
      // Refrescar la lista para que aparezca la nueva (se crea al enviar el primer mensaje)
      const ul = $chat('chat-conversaciones-items');
      ul.innerHTML = '';
      $chat('chat-conversaciones-vacio').hidden = false;
    }

    // Inicializar multi-chat cuando el widget esté listo
    ensureChatPanel().then(() => {
      loadConversaciones();

      // Botón: nueva conversación
      const btnNueva = $chat('chat-nueva-conversacion');
      if (btnNueva) {
        btnNueva.addEventListener('click', crearNuevaConversacion);
      }

      // Botón: cerrar lista (móvil)
      const btnCerrar = $chat('chat-lista-cerrar');
      if (btnCerrar) {
        btnCerrar.addEventListener('click', () => {
          const lista = $chat('chat-conversaciones-lista');
          if (lista) lista.classList.add('hidden');
        });
      }

      // Switch: voz de lectura (control de pago por locución)
      const btnVoz = $chat('chat-voz-switch');
      if (btnVoz) {
        const pista = btnVoz.querySelector('[data-switch-pista]');
        const boton = btnVoz.querySelector('[data-switch-boton]');
        const texto = btnVoz.querySelector('[data-switch-texto]');
        function aplicarVoz(on) {
          vozHabilitada = on;
          // Propaga el estado al widget de chat (si ya está montado).
          if (chatWidget && typeof chatWidget.setTtsAuto === 'function') chatWidget.setTtsAuto(on);
          if (on) {
            pista.classList.remove('bg-slate-200');
            pista.classList.add('bg-brand-600');
            boton.classList.remove('translate-x-0.5');
            boton.classList.add('translate-x-4');
            btnVoz.setAttribute('aria-checked', 'true');
            texto.textContent = 'Voz de lectura · activada';
          } else {
            pista.classList.remove('bg-brand-600');
            pista.classList.add('bg-slate-200');
            boton.classList.remove('translate-x-4');
            boton.classList.add('translate-x-0.5');
            btnVoz.setAttribute('aria-checked', 'false');
            texto.textContent = 'Voz de lectura';
          }
        }
        btnVoz.addEventListener('click', () => aplicarVoz(!vozHabilitada));
        // Estado inicial: apagada
        aplicarVoz(false);
      }

      // Volver a cargar conversaciones cuando se recupere el balance (sesión activa)
      document.addEventListener('wallet:balance-updated', () => {
        loadConversaciones();
      });
    });

    // ---- Contexto del informe para el chat ----
    // El módulo del analizador avisa (evento 'cv-ats:informe') cuando hay un
    // informe listo. Con el interruptor "Usar mi informe como contexto"
    // (ACTIVO por defecto) cada mensaje lleva el informe pegado al frente,
    // así el asistente responde siempre sobre ese análisis. Apagado, el
    // asistente responde en general. No es una llamada extra ni un cobro
    // extra: el contexto viaja dentro del mismo mensaje.
    const CONTEXTO_PREF_KEY = 'aj:chat-contexto-informe';
    const CONTEXTO_INFORME_KEY = 'aj:ultimo-informe-contexto';
    const CONTEXTO_MAX_CHARS = 6000;

    function contextoActivo() {
      try {
        const guardado = localStorage.getItem(CONTEXTO_PREF_KEY);
        return guardado === null ? true : guardado !== '0';
      } catch (_) { return true; }
    }

    function informeGuardado() {
      try { return String(localStorage.getItem(CONTEXTO_INFORME_KEY) || '').trim(); }
      catch (_) { return ''; }
    }

    document.addEventListener('cv-ats:informe', (evento) => {
      const detalle = (evento && evento.detail) || {};
      const texto = String(detalle.texto || '').trim();
      if (!texto) return;
      try { localStorage.setItem(CONTEXTO_INFORME_KEY, texto); } catch (_) { /* no crítico */ }
    });

    function pintarSwitch(activo) {
      const interruptor = document.getElementById('chat-contexto-switch');
      if (!interruptor) return;
      interruptor.setAttribute('aria-checked', String(activo));
      const pista = interruptor.querySelector('[data-switch-pista]');
      const boton = interruptor.querySelector('[data-switch-boton]');
      if (pista) {
        pista.classList.toggle('bg-brand-600', activo);
        pista.classList.toggle('bg-slate-300', !activo);
      }
      if (boton) {
        boton.classList.toggle('translate-x-4', activo);
        boton.classList.toggle('translate-x-0.5', !activo);
      }
    }

    (function wireInterruptorContexto() {
      const interruptor = document.getElementById('chat-contexto-switch');
      if (!interruptor) return;
      pintarSwitch(contextoActivo());
      interruptor.addEventListener('click', () => {
        const nuevo = interruptor.getAttribute('aria-checked') !== 'true';
        pintarSwitch(nuevo);
        try { localStorage.setItem(CONTEXTO_PREF_KEY, nuevo ? '1' : '0'); } catch (_) { /* no crítico */ }
      });
    })();

    function mensajeConContexto(question) {
      if (!contextoActivo()) return question;
      const informe = informeGuardado();
      if (!informe) return question;
      const recorte = informe.length > CONTEXTO_MAX_CHARS
        ? informe.slice(0, CONTEXTO_MAX_CHARS) + '\n[…informe recortado…]'
        : informe;
      return 'Contexto de referencia (informe de mi análisis de CV contra la oferta):\n\n'
        + recorte
        + '\n\nMi pregunta: ' + question;
    }

    async function deliverToChat(conversationId, question, assistantText) {
      if (!conversationId) return;
      try {
        const w = await ensureChatPanel();
        if (!w) return;
        if (typeof w.setConversationId === 'function') w.setConversationId(conversationId);
        w.addMessage('user', question);
        w.addMessage('assistant', assistantText);
      } catch (e) {
        console.error('chat delivery failed:', e);
      }
    }

    // Entrega del informe como chat. addMessage renderiza SOLO texto plano
    // (textContent, sin HTML), así que la burbuja lleva un resumen breve y
    // el informe completo permanece en #result-html (HTML de confianza del
    // InformeRenderer, desplazable). El texto siempre revela el costo.
    function deliverInformeToChat(d, a, url) {
      if (!d.conversation_id) return;
      let score = null;
      try {
        const parsed = JSON.parse(a.answer);
        if (parsed && typeof parsed.score === 'number') score = parsed.score;
      } catch (_) { /* informe de texto plano: sin puntaje */ }
      const credits = d.credits_charged || a.credits_charged || 0;
      const summary = 'Listo: generé el informe de cumplimiento de la Ley 21.719'
        + (score !== null ? ` (puntaje ${score}/100)` : '')
        + `. Se descontaron ${credits} crédito${credits === 1 ? '' : 's'} por este análisis.`
        + ' El detalle completo está en el recuadro «Análisis» de arriba, donde puedes desplazarte para verlo entero.'
        + ' Si quieres, pregúntame aquí lo que necesites sobre este informe.';
      deliverToChat(d.conversation_id,
        'Analiza el cumplimiento de la Ley 21.719 en: ' + (a.url || url || ''), summary);
    }

    // Entrega del fallo como chat: SIN informe, solo el aviso empático
    // clasificado server-side (WAF vs genérico). El panel mantiene
    // showError con el mismo texto.
    function deliverFailureToChat(d, url) {
      if (!d.conversation_id) return;
      const notice = d.notice
        || 'El análisis no pudo completarse. No se te cobró ningún crédito: puedes intentarlo de nuevo cuando quieras.';
      deliverToChat(d.conversation_id,
        'Analiza el cumplimiento de la Ley 21.719 en: ' + (url || ''), notice);
    }

    // Consulta el estado del trabajo cada pocos segundos hasta done/failed.
    // ---- Retomar al re-entrar: el job vive en el servidor ----
    // El análisis sigue corriendo aunque se cierre o refresque la página:
    // guardamos el operation_id activo y, al volver a entrar, mostramos el
    // spinner si sigue en curso o el resultado/aviso si ya terminó.
    const ACTIVE_OP_KEY = 'ld_active_analysis';

    // Último informe ya visto por este navegador: marca para que un informe
    // NUEVO se abra solo al reingresar ("entregado sin esperar clics").
    const SEEN_OP_KEY = 'ld_seen_informe_op';

    function rememberSeenInforme(operationId) {
      try { localStorage.setItem(SEEN_OP_KEY, operationId); } catch (_) { /* no crítico */ }
    }

    /**
     * Al entrar al panel, si el informe más reciente es más nuevo que el
     * último visto y no hay un escaneo activo retomándose, lo abre
     * automáticamente en su burbuja del historial y lo deja a la vista.
     * Server-side (ley-datos-history), así que también cubre reingreso por
     * otro dispositivo o storage limpio.
     */
    let autoOpenDone = false;
    // ---- Deep link de notificaciones: /app.html#informe=<operation_id> ----
    // El CTA "Ver informe" (in-app y correo) aterriza en el panel con el
    // informe EXACTO abierto y expandido, no en la portada. Falso si el hash
    // no trae operation_id conocido (así el auto-open de novedades corre
    // igual que siempre).
    function openInformeFromHash() {
      let opId = '';
      try {
        const match = /informe=([A-Za-z0-9._-]+)/.exec(window.location.hash || '');
        opId = match ? decodeURIComponent(match[1]) : '';
      } catch (_) { opId = ''; }
      if (!opId) return false;

      const bubbles = Array.from(document.querySelectorAll('#history [role="button"][data-operation-id]'));
      const target = bubbles.find((el) => el.dataset.operationId === opId);
      if (!target) return false; // informe viejo borrado u op aún sin historia

      showPanel('conversaciones');
      target.click();
      target.scrollIntoView({ behavior: 'smooth', block: 'start' });
      try {
        // Hash consumido: recargar no re-dispara el salto.
        window.history.replaceState(null, '', window.location.pathname);
      } catch (_) { /* sin crítica: si falla, solo queda el hash en la barra */ }
      return true;
    }

    function autoOpenLatestInforme() {
      if (autoOpenDone) return;
      const latest = (Array.isArray(state.analyses) ? state.analyses : []).find((it) => it && it.operation_id);
      if (!latest) return;
      let hasActive = false;
      try { hasActive = hasActiveSavedAnalysis(); } catch (_) { /* no crítico */ }
      let seen = null;
      try { seen = localStorage.getItem(SEEN_OP_KEY); } catch (_) { /* no crítico */ }
      rememberSeenInforme(latest.operation_id);
      if (seen === latest.operation_id || hasActive) return;
      autoOpenDone = true;
      const firstBubble = $('history').firstElementChild && $('history').firstElementChild.querySelector('[role="button"]');
      if (firstBubble) {
        firstBubble.click();
        firstBubble.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }
    }

    // ---- Estado de la CAPTURA de contenido (resume por refresh) ----
    const CAPTURE_KEY = 'ld_active_capture';
    const CAPTURE_FRESH_MS = 180000; // el capture síncrono tarda <= ~90s

    function rememberActiveCapture(url, operationId) {
      try { localStorage.setItem(CAPTURE_KEY, JSON.stringify({ url, operationId, startedAt: Date.now() })); } catch (_) { /* no crítico */ }
    }

    function clearActiveCapture() {
      try { localStorage.removeItem(CAPTURE_KEY); } catch (_) { /* no crítico */ }
    }

    function showCaptureBox(text) {
      $('capture-status').textContent = text;
      $('capture-box').classList.remove('hidden');
    }

    function hideCaptureBox() {
      $('capture-box').classList.add('hidden');
    }

    function pollCaptureStatus(operationId, attempts) {
      const left = (attempts || 0);
      if (left > 45) { // ~3 min sin confirmación
        clearActiveCapture();
        hideCaptureBox();
        showCaptureBox('No pudimos confirmar la captura en este momento. No se te cobró de más: si el contenido no aparece, inténtalo de nuevo.');
        setTimeout(hideCaptureBox, 8000);
        return;
      }
      fetch(window.API('/content/ingest?operation_id=') + encodeURIComponent(operationId), {
        headers: authHeaders(), credentials: 'include'
      }).then((r) => r.json()).then((d) => {
        const st = d && d.data && d.data.status;
        if (st === 'done') {
          clearActiveCapture();
          showCaptureBox('La captura terminó: el contenido ya está en el RAG y disponible en el chat.');
          setTimeout(hideCaptureBox, 6000);
          if (typeof d.data.new_balance === 'number') setBalance(d.data.new_balance);
        } else if (st === 'processing') {
          setTimeout(() => pollCaptureStatus(operationId, left + 1), 4000);
        } else {
          clearActiveCapture();
          hideCaptureBox();
        }
      }).catch(() => setTimeout(() => pollCaptureStatus(operationId, left + 1), 4000));
    }

    function resumeActiveCapture() {
      let saved;
      try { saved = JSON.parse(localStorage.getItem(CAPTURE_KEY) || 'null'); } catch (_) { saved = null; }
      if (!saved || !saved.operationId) return;
      if (!saved.startedAt || (Date.now() - saved.startedAt) > CAPTURE_FRESH_MS) { clearActiveCapture(); return; }
      showCaptureBox('Retomando: seguimos capturando el contenido de ' + hostFromUrl(saved.url || '') + '. No necesitas hacer nada.');
      pollCaptureStatus(saved.operationId, 0);
    }

    function hasActiveSavedAnalysis() {
      const saved = JSON.parse(localStorage.getItem(ACTIVE_OP_KEY) || 'null');
      return Boolean(saved && saved.operationId);
    }

    function rememberActiveAnalysis(operationId, url) {
      try { localStorage.setItem(ACTIVE_OP_KEY, JSON.stringify({ operationId, url })); } catch (_) { /* storage lleno/bloqueado: no crítico */ }
    }

    function clearActiveAnalysis() {
      try { localStorage.removeItem(ACTIVE_OP_KEY); } catch (_) { /* no crítico */ }
    }

    async function resumeActiveAnalysis() {
      let saved;
      try { saved = JSON.parse(localStorage.getItem(ACTIVE_OP_KEY) || 'null'); } catch (_) { saved = null; }
      if (!saved || !saved.operationId) return;
      const { operationId, url } = saved;
      try {
        const r = await fetch(window.API('/analyzer/jobs?operation_id=') + encodeURIComponent(operationId), {
          method: 'GET',
          headers: authHeaders(),
          credentials: 'include'
        });
        if (!r.ok) { clearActiveAnalysis(); return; } // sesión vencida o job ajeno: limpiar en silencio
        const d = await r.json();
        if (d.status === 'done') {
          clearActiveAnalysis();
          const a = d.analysis || {};
          $('result').classList.remove('hidden');
          showResult(a);
          $('result-meta').textContent = `${(a.chars || 0).toLocaleString('es-CL')} caracteres · ${fmt(d.credits_charged || 0)}`;
          showResultActions(operationId);
          refreshBalance();
          deliverInformeToChat(d, a, url);
          $('result').scrollIntoView({ behavior: 'smooth', block: 'start' });
          return;
        }
        if (d.status === 'failed') {
          clearActiveAnalysis();
          showError(d.notice || d.error || 'El análisis no pudo completarse. No se te cobró ningún crédito: puedes intentarlo de nuevo cuando quieras.');
          deliverFailureToChat(d, url);
          return;
        }
        if (d.error) { clearActiveAnalysis(); return; }
        // pending / processing: retomar spinner y polling donde iban.
        const btn = $('analyze-btn');
        btn.disabled = true;
        btn.textContent = 'Analizando…';
        $('url-input').value = url || $('url-input').value;
        pollStatus(operationId, url);
      } catch (_) {
        clearActiveAnalysis();
      }
    }

    async function pollStatus(operationId, url) {
      const btn = $('analyze-btn');
      $('waiting').classList.remove('hidden');
      for (let attempt = 0; attempt < POLL_MAX_ATTEMPTS; attempt++) {
        await new Promise(resolve => setTimeout(resolve, POLL_INTERVAL_MS));
        let d;
        try {
          const r = await fetch(window.API('/analyzer/jobs?operation_id=') + encodeURIComponent(operationId), {
            method: 'GET',
            headers: authHeaders(),
            credentials: 'include'
          });
          d = await r.json();
        } catch (_) {
          continue; // Error transitorio de red: seguimos preguntando.
        }

        if (d.status === 'done') {
          clearActiveAnalysis();
          $('waiting').classList.add('hidden');
          const a = d.analysis || {};
          $('result').classList.remove('hidden');
          showResult(a);
          $('result-meta').textContent =
            `${(a.chars || 0).toLocaleString('es-CL')} caracteres · ${fmt(d.credits_charged || 0)}`;
          showResultActions(operationId);
          loadHistory();
          refreshBalance();
          btn.disabled = false;
          btn.textContent = 'Analizar';
          deliverInformeToChat(d, a, url);
          return;
        }

        if (d.status === 'failed') {
          clearActiveAnalysis();
          $('waiting').classList.add('hidden');
          // Aviso empático clasificado (WAF vs genérico); nunca el error
          // técnico crudo. Sin informe en ningún lado.
          showError(d.notice || d.error || 'El análisis no pudo completarse. No se te cobró ningún crédito: puedes intentarlo de nuevo cuando quieras.');
          btn.disabled = false;
          btn.textContent = 'Analizar';
          deliverFailureToChat(d, url);
          return;
        }

        if (d.error) { // p. ej. 401 (sesión) u 404: no tiene sentido seguir.
          clearActiveAnalysis();
          $('waiting').classList.add('hidden');
          showError(d.error);
          btn.disabled = false;
          btn.textContent = 'Analizar';
          return;
        }
        // pending / processing: seguimos esperando.
      }
      $('waiting').classList.add('hidden');
      showError('El análisis está tomando más tiempo del esperado. Sigue en cola y no se te cobró nada: vuelve a intentarlo más tarde o escríbenos si necesitas ayuda.');
      btn.disabled = false;
      btn.textContent = 'Analizar';
    }

    // Actualiza el saldo tras un cobro (el botón Analizar quedó deshabilitado
    // hasta que el resultado llega).
    async function refreshBalance() {
      try {
        const me = await fetch(window.API('/auth/me?heart=atscv'), { credentials: 'include' });
        if (!me.ok) return;
        const meData = await me.json();
        const payload = meData && meData.data ? meData.data : {};
        if (typeof payload.balance === 'number') setBalance(payload.balance);
      } catch (_) { /* el saldo no es crítico */ }
    }

    // Menú de usuario del header desktop: el avatar abre un dropdown con dos
    // acciones (Perfil / Cerrar sesión). El círculo reutiliza el módulo
    // compartido /js/avatar.js — el MISMO render que usa el panel de perfil —
    // y se repinta cuando el perfil cambia de nombre o de foto.
    function avatarUser() {
      return ((state.user || {}).user) || state.user || {};
    }
    async function renderHeaderAvatar() {
      const btn = $('user-avatar-btn');
      if (!btn) return;
      try {
        const m = await import('../avatar.js?v=2');
        const u = avatarUser();
      btn.replaceChildren(m.avatarNode(u, 'lg'));
      // Hover tooltip: the person's name travels with the header avatar.
      btn.title = (u && typeof u.name === 'string' && u.name.trim()) ? u.name.trim() : 'Mi perfil';
      } catch (_) { /* sin módulo: queda la imagen de reserva; el menú sigue funcionando */ }
    }
    function openUserMenu() {
      const menu = $('user-avatar-menu');
      const btn = $('user-avatar-btn');
      if (!menu || !btn) return;
      menu.classList.remove('hidden');
      btn.setAttribute('aria-expanded', 'true');
    }
    function closeUserMenu() {
      const menu = $('user-avatar-menu');
      const btn = $('user-avatar-btn');
      if (menu) menu.classList.add('hidden');
      if (btn) btn.setAttribute('aria-expanded', 'false');
    }
    if (!window.__ldUserMenuWired) {
      window.__ldUserMenuWired = true;
      const avatarBtn = $('user-avatar-btn');
      if (avatarBtn) {
        avatarBtn.addEventListener('click', function (e) {
          e.stopPropagation();
          const menu = $('user-avatar-menu');
          if (menu && menu.classList.contains('hidden')) openUserMenu(); else closeUserMenu();
        });
        // "Perfil": cierra el menú y navega por el mismo showPanel del resto.
        const profileItem = $('user-menu-profile');
        if (profileItem) profileItem.addEventListener('click', function () {
          closeUserMenu();
          showPanel('perfil');
        });
        // Clic fuera del menú: lo cierra.
        document.addEventListener('click', function (e) {
          const wrap = $('user-avatar-wrap');
          if (wrap && !wrap.contains(e.target)) closeUserMenu();
        });
        // Escape: lo cierra (igual que el menú compacto del burger).
        document.addEventListener('keydown', function (e) {
          if (e.key === 'Escape') closeUserMenu();
        });
      }
    }

    // Manejar logout desde el menú de usuario (desktop) y desde el menú
    // compacto en pantallas chicas: dos triggers, el MISMO reset exacto de
    // siempre — fetch /auth/logout, limpiar el JWT de localStorage y
    // recargar hacia el gate de ley-datos.
    ['user-menu-logout', 'session-logout-mobile'].forEach(function (logoutId) {
      const logoutTrigger = $(logoutId);
      if (logoutTrigger) logoutTrigger.addEventListener('click', async (e) => {
        e.preventDefault();
        try { window.ldCloseHeaderMenu && window.ldCloseHeaderMenu(); } catch (_) { /* no crítico */ }
        try {
          closeUserMenu();
          await fetch(window.API('/auth/logout'), { method: 'POST', credentials: 'include' });
          // Limpiar localStorage JWT si existe
          try { localStorage.removeItem('jwt'); } catch (_) { /* no crítico */ }
          // Recargar para ver la gate
          window.location.href = 'index.html';
        } catch (_) { /* error silencioso, intenta el remove igual */ }
      });
    });

    // ---- Header responsive: burger menu (tablet/phone) ----
    // Abre/cierra el dropdown compacto de la nav. Accesible: botón icon-only
    // con aria-label (cambia Abrir/Cerrar menú), aria-expanded y
    // aria-controls; Escape lo cierra y también elegir una pestaña. El guard
    // evita doble cableado: este script repite secciones históricas.
    if (!window.__ldHeaderMenuWired) {
      window.__ldHeaderMenuWired = true;

      function closeHeaderMenu() {
        const panel = $('header-menu-panel');
        const toggle = $('header-menu-toggle');
        const iconOpen = $('header-menu-icon-open');
        const iconClose = $('header-menu-icon-close');
        if (!panel) return;
        panel.classList.add('hidden');
        panel.classList.remove('flex');
        if (toggle) {
          toggle.setAttribute('aria-expanded', 'false');
          toggle.setAttribute('aria-label', 'Abrir menú');
        }
        if (iconOpen) iconOpen.classList.remove('hidden');
        if (iconClose) iconClose.classList.add('hidden');
      }

      function openHeaderMenu() {
        const panel = $('header-menu-panel');
        const toggle = $('header-menu-toggle');
        const iconOpen = $('header-menu-icon-open');
        const iconClose = $('header-menu-icon-close');
        if (!panel) return;
        panel.classList.remove('hidden');
        panel.classList.add('flex');
        if (toggle) {
          toggle.setAttribute('aria-expanded', 'true');
          toggle.setAttribute('aria-label', 'Cerrar menú');
        }
        if (iconOpen) iconOpen.classList.add('hidden');
        if (iconClose) iconClose.classList.remove('hidden');
      }

      window.ldCloseHeaderMenu = closeHeaderMenu;

      const menuToggle = $('header-menu-toggle');
      if (menuToggle) {
        menuToggle.addEventListener('click', function () {
          if ($('header-menu-panel').classList.contains('hidden')) {
            openHeaderMenu();
          } else {
            closeHeaderMenu();
          }
        });
      }

      document.addEventListener('keydown', function (e) {
        if (e.key === 'Escape' && window.ldCloseHeaderMenu) window.ldCloseHeaderMenu();
      });

      // La fila móvil de paneles vive fuera del burger; si el menú está
      // abierto, elegir un panel también lo cierra. La navegación la lleva
      // el wiring compartido de .nav-item[data-panel].
      document.querySelectorAll('#header-nav-mobile .nav-item[data-panel]').forEach(function (button) {
        button.addEventListener('click', closeHeaderMenu);
      });
    }

    // Iconos ⬇️/🗑️ sobre el resultado fresco: el análisis ya está
    // persistido en url_analyses, así que borrar usa su operation_id.
    function showResultActions(operationId) {
      const wrap = $('result-actions');
      wrap.replaceChildren(
        actionIcon('download', 'Descargar PDF', 'rounded p-1 text-slate-500 transition hover:bg-slate-200 hover:text-brand-700'),
        actionIcon('trash', 'Eliminar análisis', 'rounded p-1 text-slate-500 transition hover:bg-slate-200 hover:text-rose-600')
      );
      wrap.classList.remove('hidden');
      wrap.classList.add('flex');
      const [dlBtn, deleteBtn] = wrap.children;
      const pseudoItem = { operation_id: operationId };
      dlBtn.addEventListener('click', () => downloadInformeDirect(operationId));
      deleteBtn.addEventListener('click', async () => {
        const ok = await deleteAnalysis(pseudoItem, null);
        if (ok) {
          $('result').classList.add('hidden');
          $('quote-box').classList.add('hidden');
          wrap.classList.add('hidden');
        }
      });
    }

    // Descarga directa del informe en PDF, sin pasar por el editor:
    // primero cotiza el costo (sin cobro) y lo muestra con transparencia;
    // la descarga real cobra solo al aceptar (idempotente por operationId).
    async function downloadInformeDirect(operationId) {
      try {
        const r = await fetch(window.API('/analyzer/analyses?operation_id=' + encodeURIComponent(operationId)), {
          headers: authHeaders(),
          credentials: 'include'
        });
        if (!r.ok) { showError('No pudimos encontrar el informe para descargar.'); return; }
        const d = await r.json();
        const a = d && d.data && d.data.analysis ? d.data.analysis : null;
        const html = a ? (a.answer_html || '') : '';
        if (!html) { showError('Este análisis no tiene un informe descargable todavía.'); return; }

        const quote = await fetch(window.API('/documents/download'), {
          method: 'POST',
          headers: authHeaders(),
          credentials: 'include',
          body: JSON.stringify({
            html,
            templateId: 'url_analyzer',
            format: 'pdf',
            operationId: self.crypto.randomUUID(),
            heart: localStorage.getItem('heart_id') || 'default',
            quote: true
          })
        }).then(x => x.json()).catch(() => null);

        if (quote && quote.pricing && typeof quote.pricing.total_credits === 'number') {
          const total = quote.pricing.total_credits;
          openDownloadConfirm(total, () => downloadDocument({ html }, 'pdf'));
          return;
        }
        await downloadDocument({ html }, 'pdf');
      } catch (e) {
        showError('No se pudo descargar el informe: ' + e.message);
      }
    }

    // ---- Historial ----
    // Iconos de acción por análisis (✏️ editar/descargar, 🗑️ eliminar),
    // mismos patrones que las burbujas del chat.
    function actionIcon(name, title, cls) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.title = title;
      btn.setAttribute('aria-label', title);
      btn.className = cls || 'rounded p-1 text-slate-400 transition hover:bg-slate-200 hover:text-brand-700';
      const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      svg.setAttribute('viewBox', '0 0 24 24');
      svg.setAttribute('fill', 'none');
      svg.setAttribute('stroke', 'currentColor');
      svg.setAttribute('stroke-width', '1.8');
      svg.setAttribute('stroke-linecap', 'round');
      svg.setAttribute('stroke-linejoin', 'round');
      svg.setAttribute('aria-hidden', 'true');
      // pointer-events none: evita crash de extensiones que leen
      // e.target.className.indexOf en SVG (SVGAnimatedString no es string).
      svg.style.pointerEvents = 'none';
      svg.classList.add('h-4', 'w-4');
      const paths = {
        pencil: 'M15.232 5.232l3.536 3.536M4 20h4l10-10-4-4L4 16v4z',
        trash: 'M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16',
        download: 'M12 4v11m0 0l-4-4m4 4l4-4M4 20h16',
        code: 'M16 18l6-6-6-6M8 6l-6 6 6 6'
      };
      const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      path.setAttribute('d', paths[name]);
      svg.appendChild(path);
      btn.appendChild(svg);
      return btn;
    }

    // Helper único de descarga: reutiliza el endpoint existente
    // /documents/download (base admin + tokens, idempotente, REST).
    // templateId 'url_analyzer' se conserva tal cual: es una etiqueta de
    // plantilla/tarifa ya registrada; cambiarla rompería la descarga.
    function downloadDocument({ html }, format = 'pdf') {
      const uuid = self.crypto.randomUUID();
      return fetch(window.API('/documents/download'), {
        method: 'POST',
        headers: authHeaders(),
        credentials: 'include',
        body: JSON.stringify({
          html: html,
          templateId: 'url_analyzer',
          format: format,
          operationId: uuid,
          heart: localStorage.getItem('heart_id') || 'default'
        })
      })
      .then(r => r.json())
      .then(d => {
        if (d.success && d.blob_base64) {
          const bin = atob(d.blob_base64);
          const bytes = new Uint8Array(bin.length);
          for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
          const url = URL.createObjectURL(new Blob([bytes], { type: 'application/octet-stream' }));
          const a = document.createElement('a');
          a.href = url;
          a.download = d.filename || ('documento.' + format);
          a.click();
          URL.revokeObjectURL(url);
          if (typeof d.new_balance === 'number') setBalance(d.new_balance);
        } else if (d.error) {
          showError('✶ ' + d.error + (typeof d.balance === 'number' ? ' (saldo: ' + d.balance + ' créditos)' : '') + '. Recarga tu billetera para continuar.');
        }
      })
      .catch(err => showError('No se pudo generar el documento: ' + err.message));
    }

    // Descarga del contenido capturado como PDF: texto completo del RAG
    // -> HTML sencillo -> mismo endpoint de descargas (cotiza y cobra igual
    // que el informe, con el modal de confirmación).
    async function downloadSourcePdf(item) {
      try {
        const text = await fetchSourceText(item.source_id);
        if (!text.trim()) { showError('Esta fuente no tiene contenido descargable.'); return; }
        const esc = (s) => s.replace(/&/g, '&').replace(/</g, '<').replace(/>/g, '>');
        const body = text.split(/\n{2,}/)
          .filter((p) => p.trim() !== '')
          .map((p) => '<p>' + esc(p.trim()).replace(/\n/g, '<br>') + '</p>')
          .join('\n');
        const html = '<h1>' + esc(item.title || item.host || 'Contenido capturado') + '</h1>' + body;
        const quote = await fetch(window.API('/documents/download'), {
          method: 'POST',
          headers: authHeaders(),
          credentials: 'include',
          body: JSON.stringify({
            html,
            templateId: 'url_analyzer',
            format: 'pdf',
            operationId: self.crypto.randomUUID(),
            heart: localStorage.getItem('heart_id') || 'atscv',
            quote: true
          })
        }).then((x) => x.json()).catch(() => null);
        if (quote && quote.pricing && typeof quote.pricing.total_credits === 'number') {
          openDownloadConfirm(quote.pricing.total_credits, () => downloadDocument({ html }, 'pdf'));
          return;
        }
        await downloadDocument({ html }, 'pdf');
      } catch (e) {
        showError('No se pudo preparar el PDF: ' + e.message);
      }
    }

    async function editAnalysis(item) {
      // Cargar el answer completo y abrir el editor con el flujo de descarga.
      try {
        const r = await fetch(window.API('/analyzer/analyses?operation_id=' + encodeURIComponent(item.operation_id)), {
          headers: authHeaders(),
          credentials: 'include'
        });
        if (!r.ok) { showError('No pudimos cargar el análisis.'); return; }
        const d = await r.json();
        const answer = d.data.analysis.answer || '';

        import('../chat-editor.js?v=' + Date.now())
          .then(() => {
            const Editor = window.ChatEditor;
            if (!Editor || typeof Editor.open !== 'function') throw new Error('ChatEditor no disponible');
            // onSave y onDownload → descarga en el formato elegido (el modal
            // ya maneja confirmación amable + cooldown 10s anti-spam).
            Editor.open(answer, downloadDocument, (format, content) => downloadDocument(content, format));
          })
          .catch(err => showError('No pudimos abrir el editor: ' + err.message));
      } catch (e) {
        showError('Error al preparar la edición: ' + e.message);
      }
    }

    // Modal rojo de borrado: no recuperable + link a privacidad.
    function confirmDangerModal({ title, message, confirmLabel }) {
      return new Promise((resolve) => {
        const overlay = document.createElement('div');
        overlay.className = 'fixed inset-0 z-50 hidden items-center justify-center bg-slate-900/40 p-4';
        const box = document.createElement('div');
        box.className = 'mx-4 w-full max-w-md rounded-2xl border border-rose-300 bg-white p-5 shadow-xl';
        const head = document.createElement('div');
        head.className = 'flex items-start gap-3';
        const iconWrap = document.createElement('span');
        iconWrap.className = 'inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-rose-50 text-rose-600';
        iconWrap.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" style="pointer-events:none" class="h-5 w-5"><path d="M12 9v4m0 4h.01M10.29 3.86L1.82 18a2 2 0 001.71 3h16.94a2 2 0 001.71-3L13.71 3.86a2 2 0 00-3.42 0z"/></svg>';
        const h = document.createElement('h3');
        h.className = 'text-base font-semibold text-rose-700';
        h.textContent = title;
        head.append(iconWrap, h);
        const msg = document.createElement('p');
        msg.className = 'mt-3 text-sm leading-relaxed text-slate-600';
        msg.textContent = message;
        const link = document.createElement('a');
        link.href = '/index.html#/privacidad';
        link.target = '_blank';
        link.rel = 'noopener';
        link.className = 'mt-2 inline-block text-xs font-medium text-brand-700 underline underline-offset-2 hover:text-brand-800';
        link.textContent = 'Ver nuestra Política de Privacidad';
        const actions = document.createElement('div');
        actions.className = 'mt-5 flex justify-end gap-2';
        const cancelBtn = document.createElement('button');
        cancelBtn.type = 'button';
        cancelBtn.className = 'rounded-lg border border-slate-300 bg-white px-4 py-2 text-sm font-medium text-slate-700 transition hover:border-slate-400';
        cancelBtn.textContent = 'Cancelar';
        const okBtn = document.createElement('button');
        okBtn.type = 'button';
        okBtn.className = 'rounded-lg bg-rose-600 px-4 py-2 text-sm font-semibold text-white transition hover:bg-rose-700';
        okBtn.textContent = confirmLabel || 'Sí, eliminar';
        actions.append(cancelBtn, okBtn);
        box.append(head, msg, link, actions);
        overlay.append(box);
        document.body.append(overlay);
        requestAnimationFrame(() => { overlay.classList.remove('hidden'); overlay.classList.add('flex'); });
        const done = (val) => { overlay.remove(); resolve(val); };
        cancelBtn.onclick = () => done(false);
        okBtn.onclick = () => done(true);
      });
    }

    async function deleteAnalysis(item, listItemEl) {
      const ok = await confirmDangerModal({
        title: '¿Eliminar este análisis?',
        message: 'El análisis y su contenido se eliminarán de forma permanente. '
          + 'Esta información no es recuperable, ni siquiera por nuestro equipo.',
        confirmLabel: 'Sí, eliminar'
      });
      if (!ok) return;
      try {
        const r = await fetch(window.API('/analyzer/analyses'), {
          method: 'DELETE',
          headers: authHeaders(),
          credentials: 'include',
          body: JSON.stringify({ operationId: item.operation_id })
        });
        const d = await r.json();
        if (!d.success) { showError(d.error || 'No pudimos eliminar el análisis.'); return false; }
        if (listItemEl) {
          listItemEl.style.transition = 'opacity 150ms ease';
          listItemEl.style.opacity = '0';
          setTimeout(() => listItemEl.remove(), 150);
        }
        state.analyses = state.analyses.filter(a => a.operation_id !== item.operation_id);
        if (state.analyses.length === 0) $('history-empty').classList.remove('hidden');
        return true;
      } catch (e) {
        showError('Error al eliminar: ' + e.message);
      }
    }

    // ---- Historial: burbujas de chat minimizadas ----
    // Cada análisis es una burbuja colapsada (estilo chat del asistente,
    // alineada a la izquierda): host, chip de puntaje, fecha y créditos,
    // con ✏️/🗑️ al pasar el cursor (mismo actionIcon que el resultado
    // fresco). Al hacer clic la burbuja se MAXIMIZA: carga perezosa del
    // detalle y el informe (HTML renderizado server-side) se muestra
    // DENTRO de la burbuja expandida. Nunca toca #result-html: el
    // informe visible de una entrega fresca no desaparece.

    // Color del chip de puntaje: >=80 verde, >=50 ámbar, >=30 naranja,
    // resto rojo; sin puntaje conocible → gris neutro.
    function scoreChipClasses(score) {
      if (score === null) return 'bg-slate-100 text-slate-500';
      if (score >= 80) return 'bg-emerald-50 text-emerald-700';
      if (score >= 50) return 'bg-amber-50 text-amber-700';
      if (score >= 30) return 'bg-orange-50 text-orange-700';
      return 'bg-rose-50 text-rose-700';
    }

    // Puntaje best-effort desde el preview de 160 caracteres (el listado
    // no trae score); null cuando el preview no alcanza el campo.
    function scoreFromText(text) {
      const m = /"score"\s*:\s*(\d+)/.exec(String(text || ''));
      return m ? Math.max(0, Math.min(100, parseInt(m[1], 10))) : null;
    }

    function hostFromUrl(url) {
      try { return new URL(url).host || url; } catch (_) { return url; }
    }

    // Informe dentro de la burbuja expandida: HTML de confianza del
    // InformeRenderer (escape server-side) o, si el answer es texto
    // antiguo/no-JSON, un <pre> con el contenido crudo (solo textContent).
    function renderInformeInBubble(detailBox, a) {
      detailBox.replaceChildren();
      const wrap = document.createElement('div');
      wrap.className = 'overflow-x-auto rounded-lg border border-slate-200 bg-white p-3 text-sm text-slate-700';
      wrap.style.maxHeight = '480px';
      wrap.style.overflow = 'auto';
      const html = typeof a.answer_html === 'string' ? a.answer_html.trim() : '';
      if (html) {
        wrap.innerHTML = html;
      } else {
        const pre = document.createElement('pre');
        pre.className = 'whitespace-pre-wrap break-words text-xs leading-relaxed text-slate-600';
        pre.textContent = a.answer || '(sin contenido)';
        wrap.append(pre);
      }
      detailBox.append(wrap);
    }

    // Clic en la burbuja: alterna minimizar/maximizar. El informe se
    // carga perezoso SOLO la primera vez; un fallo de carga deja la burbuja
    // reintentable y muestra un aviso amable, nunca un error técnico.
    async function viewAnalysis(item, bubble, detailBox, chevron, chipEl) {
      const expanded = bubble.dataset.expanded === '1';
      if (expanded) {
        bubble.dataset.expanded = '0';
        bubble.setAttribute('aria-expanded', 'false');
        chevron.classList.remove('rotate-180');
        detailBox.classList.add('hidden');
        return;
      }
      bubble.dataset.expanded = '1';
      bubble.setAttribute('aria-expanded', 'true');
      chevron.classList.add('rotate-180');
      detailBox.classList.remove('hidden');
      if (detailBox.dataset.loaded === '1') return;

      const loading = document.createElement('p');
      loading.className = 'text-xs text-slate-400';
      loading.textContent = 'Cargando informe…';
      detailBox.replaceChildren(loading);
      try {
        const r = await fetch(window.API('/analyzer/analyses?operation_id=' + encodeURIComponent(item.operation_id)), {
          headers: authHeaders(),
          credentials: 'include'
        });
        if (!r.ok) throw new Error('respuesta ' + r.status);
        const d = await r.json();
        const a = d && d.data && d.data.analysis ? d.data.analysis : null;
        if (!a) throw new Error('sin análisis');
        renderInformeInBubble(detailBox, a);
        detailBox.dataset.loaded = '1';
        // El detalle trae el informe completo: actualizar el chip con el
        // puntaje real si el preview del listado no lo traía.
        const fullScore = scoreFromText(a.answer);
        if (fullScore !== null && chipEl.dataset.upgraded !== '1') {
          chipEl.dataset.upgraded = '1';
          chipEl.textContent = 'Puntaje ' + fullScore + '/100';
          chipEl.className = 'shrink-0 rounded-full px-2 py-0.5 text-[11px] font-semibold ' + scoreChipClasses(fullScore);
        }
      } catch (e) {
        const retry = document.createElement('p');
        retry.className = 'text-xs leading-relaxed text-slate-500';
        retry.textContent = 'No pudimos cargar el informe en este momento. '
          + 'Puedes intentarlo de nuevo en un momento; esto no tiene costo.';
        detailBox.replaceChildren(retry);
        detailBox.classList.add('hidden');
        bubble.dataset.expanded = '0';
        bubble.setAttribute('aria-expanded', 'false');
        chevron.classList.remove('rotate-180');
      }
    }

    async function loadHistory() {
      try {
        const r = await fetch(window.API('/analyzer/analyses?limit=20'), {
          headers: authHeaders(),
          credentials: 'include'
        });
        if (r.status === 401) return;
        const d = await r.json();
        const items = d && d.data && Array.isArray(d.data.analyses) ? d.data.analyses : [];
        state.analyses = items;
        $('history-empty').classList.toggle('hidden', items.length > 0);
        const list = $('history');
        list.replaceChildren();
        for (const item of items) {
          const li = document.createElement('li');
          li.className = 'group flex justify-start';

          // Burbuja estilo chat del asistente (alineada a la izquierda).
          const bubble = document.createElement('div');
          bubble.className = 'w-full cursor-pointer rounded-2xl rounded-bl-sm border border-slate-200 bg-slate-50 px-3.5 py-2.5 text-sm text-slate-800 transition hover:border-brand-300';
          bubble.dataset.expanded = '0';
          bubble.dataset.operationId = item.operation_id || '';
          bubble.setAttribute('role', 'button');
          bubble.setAttribute('tabindex', '0');
          bubble.setAttribute('aria-expanded', 'false');
          bubble.setAttribute('aria-label', 'Ver el informe de ' + (item.url || ''));

          // Encabezado: host + chip de puntaje + fecha/créditos + acciones.
          const header = document.createElement('div');
          header.className = 'flex items-center gap-2';
          const hostEl = document.createElement('p');
          hostEl.className = 'min-w-0 flex-1 truncate text-sm font-medium text-slate-800';
          hostEl.textContent = hostFromUrl(item.url || '');

          const chipEl = document.createElement('span');
          const previewScore = scoreFromText(item.preview);
          chipEl.className = 'shrink-0 rounded-full px-2 py-0.5 text-[11px] font-semibold ' + scoreChipClasses(previewScore);
          chipEl.textContent = previewScore !== null ? 'Puntaje ' + previewScore + '/100' : 'Puntaje —';

          const metaEl = document.createElement('p');
          metaEl.className = 'shrink-0 text-[11px] text-slate-400';
          metaEl.textContent = new Date(item.created_at).toLocaleString('es-CL') + ' · ' + fmt(item.credits_charged);

          // Acciones: aparecen al hover (mismo patrón que el resultado
          // fresco y las burbujas del chat); no expanden la burbuja.
          const actions = document.createElement('div');
          actions.className = 'flex items-center gap-1 self-center opacity-0 group-hover:opacity-100 transition-opacity duration-150';
          const dlBtn = actionIcon('download', 'Descargar PDF');
          dlBtn.addEventListener('click', (e) => { e.stopPropagation(); downloadInformeDirect(item.operation_id); });
          const deleteBtn = actionIcon('trash', 'Eliminar análisis', 'rounded p-1 text-slate-500 transition hover:bg-slate-200 hover:text-rose-600');
          deleteBtn.addEventListener('click', (e) => { e.stopPropagation(); deleteAnalysis(item, li); });
          actions.append(dlBtn, deleteBtn);

          const chevron = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
          chevron.setAttribute('viewBox', '0 0 24 24');
          chevron.setAttribute('fill', 'none');
          chevron.setAttribute('stroke', 'currentColor');
          chevron.setAttribute('stroke-width', '2');
          chevron.setAttribute('stroke-linecap', 'round');
          chevron.setAttribute('stroke-linejoin', 'round');
          chevron.setAttribute('aria-hidden', 'true');
          chevron.classList.add('h-4', 'w-4', 'shrink-0', 'text-slate-400', 'transition-transform');
          const chevronPath = document.createElementNS('http://www.w3.org/2000/svg', 'path');
          chevronPath.setAttribute('d', 'M19 9l-7 7-7-7');
          chevron.append(chevronPath);

          header.append(hostEl, chipEl, metaEl, actions, chevron);

          // Cuerpo expandido: el informe se renderiza AQUÍ (nunca en
          // #result-html), con scroll propio.
          const detailBox = document.createElement('div');
          detailBox.className = 'hidden mt-3';

          const toggle = () => viewAnalysis(item, bubble, detailBox, chevron, chipEl);
          bubble.addEventListener('click', toggle);
          bubble.addEventListener('keydown', (e) => {
            if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggle(); }
          });

          bubble.append(header, detailBox);
          li.append(bubble);
          list.append(li);
        }
      } catch (_) { /* historial no crítico */ }
    }

    $('history-refresh').addEventListener('click', loadHistory);

    // ---- Fuentes del RAG (sitios capturados + informes + adjuntos) ----
    // Lista unificada server-side: mismas acciones por item (expandir
    // contenido, editar con Quill y reprocesar, borrar, toggle chat) y el
    // instructivo de conexión para las capturas (wci_*).
    let captureMeta = {}; // { source_id: {md?, snippet_heart?, snippet_owner?} }

    function loadCaptureMeta() {
      try { captureMeta = JSON.parse(localStorage.getItem('ld_capture_meta') || '{}'); } catch (_) { captureMeta = {}; }
      // migrar la lista vieja si existe
      try {
        const old = JSON.parse(localStorage.getItem('ld_capture_list') || '[]');
        for (const it of old) {
          if (it.source_id && !captureMeta[it.source_id]) {
            captureMeta[it.source_id] = { md: it.markdown || '', snippet_heart: it.snippet_heart || '', snippet_owner: it.snippet_owner || '' };
          }
        }
        localStorage.removeItem('ld_capture_list');
        localStorage.setItem('ld_capture_meta', JSON.stringify(captureMeta));
      } catch (_) { /* no crítico */ }
    }

    function saveCaptureMeta() {
      try { localStorage.setItem('ld_capture_meta', JSON.stringify(captureMeta)); } catch (_) { /* no crítico */ }
    }

    // Mini render markdown (escape-first: solo tags construidos aquí).
    function escMd(s) {
      return String(s == null ? '' : s)
        .replace(/&/g, '&' + 'amp;').replace(/</g, '&' + 'lt;').replace(/>/g, '&' + 'gt;')
        .replace(/"/g, '&' + 'quot;').replace(/'/g, '&' + '#39;');
    }
    function mdInlineLocal(s) {
      s = s.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+|\/[^\s)]*)\)/g, (m, t, u) => '<a href="' + u + '" target="_blank" rel="noopener noreferrer">' + t + '</a>');
      s = s.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
      return s;
    }
    function renderMiniMd(raw) {
      const out = [];
      let para = null;
      const closePara = () => { if (para !== null) { out.push('<p style="margin:0 0 6px;">' + para + '</p>'); para = null; } };
      for (const line of String(raw || '').split(/\r?\n/)) {
        const t = line.trim();
        if (t === '') { closePara(); continue; }
        const h = t.match(/^#{1,4}\s+(.*)$/);
        if (h) { closePara(); out.push('<p style="margin:8px 0 4px;font-weight:700;">' + mdInlineLocal(escMd(h[1])) + '</p>'); continue; }
        const b = t.match(/^[-•]\s+(.*)$/);
        if (b) { closePara(); out.push('<p style="margin:0 0 2px 12px;">• ' + mdInlineLocal(escMd(b[1])) + '</p>'); continue; }
        const seg = mdInlineLocal(escMd(t));
        para = para === null ? seg : para + '<br>' + seg;
      }
      closePara();
      return out.join('');
    }

    // ---- Voz de lectura del chat corporativo (Web Speech API) ----
    // La síntesis ocurre en el navegador de quien escucha: la lista sale de
    // las voces que ese navegador expone. La API no informa género, así que se
    // reconoce por nombre y solo se etiqueta cuando se reconoce.
    const TTS_CFG_PREFIX = 'ld_tts_cfg_';
    const TTS_MALE_RE = /(jorge|diego|carlos|enrique|pablo|juan|andres|andrés|ricardo|manuel|gonzalo|raul|raúl|david|mark|george|daniel|james|male|hombre)/i;
    const TTS_FEMALE_RE = /(monica|mónica|sabina|helena|laura|lucia|lucía|paulina|elena|carmen|isabela|marisol|esperanza|sofia|sofía|camila|zira|aria|jenny|samantha|susan|karen|female|mujer)/i;

    // Corazón actual del panel (mismo criterio que el resto del SPA).
    function ttsCfgHeart() {
      return localStorage.getItem('heart_id') || 'atscv';
    }

    function ttsCfgKey() {
      const uid = ((state.user || {}).user || {}).id || 'anon';
      return TTS_CFG_PREFIX + uid;
    }

    // Caché local: alimenta el render instantáneo y sirve de respaldo si el
    // servidor no responde. La fuente de verdad es el servidor (owner+heart).
    function loadTtsCfg() {
      try {
        const raw = JSON.parse(localStorage.getItem(ttsCfgKey()) || 'null');
        if (raw && typeof raw === 'object') {
          return {
            enabled: raw.enabled !== false,
            voice: String(raw.voice || ''),
            accent: typeof raw.accent === 'string' && /^#[0-9a-fA-F]{6}$/.test(raw.accent) ? raw.accent : '#4f46e5',
            position: raw.position === 'left' ? 'left' : 'right',
            avatar_url: typeof raw.avatar_url === 'string' && raw.avatar_url !== '' ? raw.avatar_url : null
          };
        }
      } catch (_) { /* sin preferencia guardada */ }
      return { enabled: true, voice: '', accent: '#4f46e5', position: 'right', avatar_url: null };
    }

    function saveTtsCfgCache(cfg) {
      try { localStorage.setItem(ttsCfgKey(), JSON.stringify(cfg)); } catch (_) { /* no crítico */ }
    }

    // Guardar = escribir el caché Y persistir en el servidor (owner+heart,
    // PUT /rag/embed-config). Si el servidor falla seguimos
    // trabajando local y no bloqueamos el panel.
    function saveTtsCfg(cfg) {
      const normalized = {
        enabled: cfg.enabled !== false,
        voice: String(cfg.voice || ''),
        accent: typeof cfg.accent === 'string' && /^#[0-9a-fA-F]{6}$/.test(cfg.accent) ? cfg.accent : '#4f46e5',
        position: cfg.position === 'left' ? 'left' : 'right',
        avatar_url: typeof cfg.avatar_url === 'string' && cfg.avatar_url !== '' ? cfg.avatar_url : null
      };
      saveTtsCfgCache(normalized);
      try {
        fetch(window.API('/rag/embed-config'), {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          credentials: 'include',
          body: JSON.stringify({
            heart: ttsCfgHeart(),
            tts_enabled: normalized.enabled,
            voice: normalized.voice,
            accent_color: normalized.accent,
            position: normalized.position
          })
        }).catch(() => { /* sin conexión: el caché local sigue mandando */ });
      } catch (_) { /* no crítico */ }
      // El demo montado no ve los cambios hasta re-inicializarse: re-montarlo
      // (con un respiro para que el POST de arriba llegue primero).
      setTimeout(remountCorporateChatDemo, 600);
    }

    // Carga autoritativa desde el servidor. Devuelve la config o null si no
    // hubo respuesta (en ese caso el caché local ya pintó la UI).
    async function refreshTtsCfg() {
      try {
        const r = await fetch(window.API('/rag/embed-config?heart=') + encodeURIComponent(ttsCfgHeart()), {
          credentials: 'include'
        });
        if (!r.ok) return null;
        const body = await r.json();
        const data = (body && body.data) || {};
        const cfg = {
          enabled: data.tts_enabled !== false,
          voice: String(data.voice || ''),
          accent: typeof data.accent_color === 'string' && /^#[0-9a-fA-F]{6}$/.test(data.accent_color) ? data.accent_color : '#4f46e5',
          position: data.position === 'left' ? 'left' : 'right',
          avatar_url: typeof data.avatar_url === 'string' && data.avatar_url !== '' ? data.avatar_url : null
        };
        saveTtsCfgCache(cfg);
        return cfg;
      } catch (_) {
        return null; // el panel sigue funcionando con el caché local
      }
    }

    function genderTag(name) {
      const n = String(name || '');
      if (TTS_MALE_RE.test(n)) return ' · hombre';
      if (TTS_FEMALE_RE.test(n)) return ' · mujer';
      return '';
    }

    // Lista corta y curada: solo voces en español (1 hombre + 2 mujeres cuando
    // el navegador las expone) y 2 en inglés. Nunca queda vacía si hay voces.
    function curatedVoices() {
      if (!window.speechSynthesis) return { es: [], en: [] };
      const all = (speechSynthesis.getVoices() || []).filter((v) => v && v.lang);
      const es = all.filter((v) => v.lang.toLowerCase().indexOf('es') === 0);
      const en = all.filter((v) => v.lang.toLowerCase().indexOf('en') === 0);
      const pick = (arr, limit, wanted) => {
        const out = [];
        for (const g of wanted) {
          const hit = arr.find((v) => genderTag(v.name) === ' · ' + g && out.indexOf(v) === -1);
          if (hit) out.push(hit);
        }
        for (const v of arr) {
          if (out.length >= limit) break;
          if (out.indexOf(v) === -1) out.push(v);
        }
        return out;
      };
      return { es: pick(es, 3, ['hombre', 'mujer', 'mujer']), en: pick(en, 2, []) };
    }

    // Pasos numerados con punto de color: formato compartido por el
    // instructivo de cada tarjeta y por la caja de código global.
    function buildStepRows(steps) {
      const frag = document.createDocumentFragment();
      for (const [color, num, text] of steps) {
        const row = document.createElement('div');
        row.className = 'flex items-start gap-2';
        const dot = document.createElement('span');
        dot.className = 'flex h-5 w-5 flex-none items-center justify-center rounded-full text-[11px] font-bold text-white';
        dot.style.backgroundColor = color;
        dot.textContent = num;
        const label = document.createElement('p');
        label.className = 'text-xs leading-relaxed text-slate-700';
        label.textContent = text;
        row.append(dot, label);
        frag.append(row);
      }
      return frag;
    }

    // Las voces llegan async en algunos navegadores (Chrome dispara
    // voiceschanged recién después de cargar): un único handler global
    // repuebla todos los selectores de voz vivos, los de las tarjetas Y el
    // de la caja global. Los selectores que quedaron fuera del DOM tras un
    // re-render se purgan solos.
    const VOICE_SELECTS = new Map();
    function trackVoiceSelect(select, fill) {
      if (!window.speechSynthesis) return;
      for (const s of Array.from(VOICE_SELECTS.keys())) {
        if (!s.isConnected) VOICE_SELECTS.delete(s);
      }
      VOICE_SELECTS.set(select, fill);
    }
    if (window.speechSynthesis) {
      speechSynthesis.onvoiceschanged = () => {
        for (const [select, fill] of Array.from(VOICE_SELECTS)) {
          if (!select.isConnected) { VOICE_SELECTS.delete(select); continue; }
          fill();
        }
      };
    }

    // Heurística local para elegir la mejor voz española disponible (misma
    // idea de puntaje que el widget del chat: voces naturales/online primero,
    // luego Google/Microsoft, español latino antes que es-ES). Solo mira las
    // voces que el propio navegador expone: sin llamadas de red.
    function pickAutoVoice(voices) {
      const es = (voices || []).filter((v) => v.lang && v.lang.toLowerCase().indexOf('es') === 0);
      if (es.length === 0) return null;
      const score = (v) => {
        const n = v.name.toLowerCase();
        let s = 0;
        if (n.indexOf('natural') >= 0 || n.indexOf('online') >= 0) s += 100;
        if (n.indexOf('google') >= 0) s += 80;
        if (n.indexOf('microsoft') >= 0) s += 60;
        if (/es-cl|es-419|es-mx|es-ar|es-co/.test(v.lang.toLowerCase())) s += 20;
        else if (v.lang.toLowerCase() === 'es-es') s += 10;
        if (v.localService) s += 5;
        return s;
      };
      return es.sort((a, b) => score(b) - score(a))[0];
    }

    // Voz para "Probar voz": la opción elegida del select ("nombre|idioma")
    // contra las voces reales del navegador; sin selección (o si la elegida
    // ya no existe) cae a la heurística local para no quedarse mudo.
    function resolveTestVoice(select) {
      const voices = speechSynthesis.getVoices() || [];
      const val = String(select.value || '');
      if (val) {
        const sep = val.lastIndexOf('|');
        const name = sep >= 0 ? val.slice(0, sep) : val;
        const lang = sep >= 0 ? val.slice(sep + 1) : '';
        const hit = voices.find((v) => v.name === name && (!lang || v.lang === lang));
        if (hit) return hit;
      }
      return pickAutoVoice(voices);
    }

    // Caja "Voz de lectura" (paso 3) COMPARTIDA: la usa el instructivo de
    // cada tarjeta y también la caja de código global. Una sola fuente de
    // verdad: la config owner+heart (tabla embed_configs vía
    // loadTtsCfg/saveTtsCfg). Incluye el botón "Probar voz": reproduce una
    // frase de muestra con speechSynthesis en el navegador del dueño, 100%
    // local (sin fetch de ningún tipo, sin cobro). onChange (opcional)
    // avisa tras cada cambio guardado.
    function buildVoiceControl(onChange) {
      const ttsCfg = loadTtsCfg();
      const voiceBox = document.createElement('div');
      voiceBox.className = 'ml-7 space-y-2 rounded-lg border border-sky-200 bg-white p-3';

      const voiceHead = document.createElement('div');
      voiceHead.className = 'flex items-center justify-between gap-2';
      const voiceTitle = document.createElement('span');
      voiceTitle.className = 'text-xs font-semibold text-slate-700';
      voiceTitle.textContent = 'Voz de lectura';

      const voiceSwitch = document.createElement('label');
      voiceSwitch.className = 'flex cursor-pointer select-none items-center gap-2';
      const voiceCheck = document.createElement('input');
      voiceCheck.type = 'checkbox';
      voiceCheck.className = 'h-4 w-4 accent-brand-600';
      voiceCheck.checked = ttsCfg.enabled;
      voiceCheck.setAttribute('aria-label', 'Activar o desactivar la voz de lectura');
      const voiceState = document.createElement('span');
      voiceState.className = 'text-[11px] font-medium text-slate-600';
      voiceState.textContent = ttsCfg.enabled ? 'Activada' : 'Desactivada';
      voiceSwitch.append(voiceCheck, voiceState);
      voiceHead.append(voiceTitle, voiceSwitch);

      const voiceSelect = document.createElement('select');
      voiceSelect.className = 'min-w-0 flex-1 rounded-lg border border-slate-300 bg-white px-2 py-1.5 text-xs text-slate-700 transition focus:border-brand-500 focus:outline-none';
      voiceSelect.setAttribute('aria-label', 'Voz de lectura');

      function fillVoiceOptions() {
        const groups = curatedVoices();
        voiceSelect.replaceChildren();
        if (groups.es.length === 0 && groups.en.length === 0) {
          voiceSelect.append(new Option('Este navegador no expone voces', ''));
          return;
        }
        const addGroup = (label, arr) => {
          if (arr.length === 0) return;
          const og = document.createElement('optgroup');
          og.label = label;
          for (const v of arr) {
            og.append(new Option(v.name + ' (' + v.lang + ')' + genderTag(v.name), v.name + '|' + v.lang));
          }
          voiceSelect.append(og);
        };
        addGroup('Español', groups.es);
        addGroup('Inglés', groups.en);
        if (ttsCfg.voice) {
          voiceSelect.value = ttsCfg.voice;
        }
        if (!voiceSelect.value && voiceSelect.options.length > 0) {
          voiceSelect.selectedIndex = 0;
        }
      }

      // Select + "Probar voz" en la misma fila. La prueba habla en el
      // navegador del dueño: corta cualquier locución en curso antes de
      // hablar, y un segundo clic detiene.
      const voiceRow = document.createElement('div');
      voiceRow.className = 'flex items-center gap-2';
      const testBtn = document.createElement('button');
      testBtn.type = 'button';
      testBtn.className = 'flex-none rounded-lg border border-slate-300 bg-white px-2 py-1.5 text-xs font-medium text-slate-700 transition hover:bg-slate-50 disabled:cursor-not-allowed';
      testBtn.textContent = 'Probar voz';
      if (!window.speechSynthesis) testBtn.classList.add('hidden');
      voiceRow.append(voiceSelect, testBtn);

      const voiceHint = document.createElement('p');
      voiceHint.className = 'text-[11px] leading-relaxed text-slate-500';
      voiceHint.textContent = 'Tus visitantes escuchan las respuestas con esta voz; cada navegador usa la más parecida que tenga. Cada locución la paga esta cuenta.';

      let speaking = false;
      function refreshVoiceBox() {
        voiceState.textContent = ttsCfg.enabled ? 'Activada' : 'Desactivada';
        voiceSelect.disabled = !ttsCfg.enabled;
        voiceSelect.classList.toggle('opacity-50', !ttsCfg.enabled);
        testBtn.disabled = !ttsCfg.enabled && !speaking;
        testBtn.classList.toggle('opacity-50', !ttsCfg.enabled && !speaking);
      }

      function setSpeakingUi(now) {
        speaking = now;
        testBtn.textContent = speaking ? 'Detener…' : 'Probar voz';
        refreshVoiceBox();
      }

      testBtn.addEventListener('click', () => {
        if (!window.speechSynthesis) return;
        if (speaking) { speechSynthesis.cancel(); return; }
        speechSynthesis.cancel(); // nunca dos locuciones encimadas
        const utter = new SpeechSynthesisUtterance('Hola, así suena la voz de lectura de tu asistente.');
        const chosen = resolveTestVoice(voiceSelect);
        if (chosen) utter.voice = chosen;
        utter.lang = chosen ? chosen.lang : 'es-CL';
        utter.onend = () => setSpeakingUi(false);
        utter.onerror = () => setSpeakingUi(false);
        setSpeakingUi(true);
        speechSynthesis.speak(utter);
      });

      voiceCheck.addEventListener('change', () => {
        ttsCfg.enabled = voiceCheck.checked;
        saveTtsCfg(ttsCfg);
        // Apagar la voz también corta lo que esté sonando.
        if (!ttsCfg.enabled && window.speechSynthesis) speechSynthesis.cancel();
        refreshVoiceBox();
        if (onChange) onChange();
      });
      voiceSelect.addEventListener('change', () => {
        ttsCfg.voice = voiceSelect.value;
        saveTtsCfg(ttsCfg);
        if (onChange) onChange();
      });

      fillVoiceOptions();
      trackVoiceSelect(voiceSelect, fillVoiceOptions);
      refreshVoiceBox();
      voiceBox.append(voiceHead, voiceRow, voiceHint);

      // El caché local ya pintó la UI; ahora el refresco autoritativo del
      // servidor (por owner+heart) corrige valores en caliente sin bloquear
      // el panel ni rearmar el instructivo.
      refreshTtsCfg().then((cfg) => {
        if (!cfg) return;
        ttsCfg.enabled = cfg.enabled;
        ttsCfg.voice = cfg.voice;
        voiceCheck.checked = cfg.enabled;
        fillVoiceOptions();
        refreshVoiceBox();
      });

      return voiceBox;
    }

    // Caja "Apariencia del bot" COMPARTIDA (feature T13): la usan el
    // instructivo de cada tarjeta y la caja de código global. Una sola
    // fuente de verdad: la config owner+heart (accent + posición van por
    // PUT/POST /rag/embed-config; el avatar por POST
    // /rag/embed-avatar). Fallo amable: si el servidor no responde,
    // el caché local sigue mandando y el panel nunca se bloquea.
    function buildAppearanceControl(onChange) {
      const cfg = loadTtsCfg();
      const box = document.createElement('div');
      box.className = 'ml-7 space-y-2 rounded-lg border border-violet-200 bg-white p-3';

      const head = document.createElement('div');
      head.className = 'flex items-center justify-between gap-2';
      const title = document.createElement('span');
      title.className = 'text-xs font-semibold text-slate-700';
      title.textContent = 'Apariencia del bot';
      head.append(title);

      // ---- Avatar (imagen del bot) ----
      const avatarRow = document.createElement('div');
      avatarRow.className = 'flex items-center gap-2';

      const preview = document.createElement('span');
      preview.className = 'flex h-10 w-10 flex-none items-center justify-center overflow-hidden rounded-full bg-slate-100 text-lg';
      preview.setAttribute('aria-label', 'Vista previa del avatar del bot');

      function renderPreview() {
        preview.replaceChildren();
        if (cfg.avatar_url) {
          const img = document.createElement('img');
          img.src = cfg.avatar_url;
          img.alt = 'Avatar del bot';
          img.className = 'h-full w-full object-cover';
          preview.append(img);
        } else {
          preview.textContent = '🤖';
        }
        removeBtn.classList.toggle('hidden', !cfg.avatar_url);
      }

      const uploadLabel = document.createElement('label');
      uploadLabel.className = 'cursor-pointer rounded-lg border border-slate-300 bg-white px-2 py-1.5 text-xs font-medium text-slate-700 transition hover:bg-slate-50';
      uploadLabel.textContent = 'Subir imagen';
      const fileInput = document.createElement('input');
      fileInput.type = 'file';
      fileInput.accept = 'image/png,image/jpeg,image/webp';
      fileInput.className = 'hidden';
      uploadLabel.append(fileInput);

      const removeBtn = document.createElement('button');
      removeBtn.type = 'button';
      removeBtn.className = 'rounded-lg border border-slate-300 bg-white px-2 py-1.5 text-xs font-medium text-slate-500 transition hover:bg-slate-50';
      removeBtn.textContent = 'Quitar';
      removeBtn.addEventListener('click', () => {
        try {
          const data = new FormData();
          data.append('heart', ttsCfgHeart());
          data.append('action', 'remove');
          fetch(window.API('/rag/embed-avatar'), { method: 'POST', credentials: 'include', body: data })
            .catch(() => null);
        } catch (_) { /* no crítico */ }
        cfg.avatar_url = null;
        saveTtsCfg(cfg);
        renderPreview();
        if (onChange) onChange();
      });

      const avatarNote = document.createElement('p');
      avatarNote.className = 'text-[11px] leading-relaxed text-slate-500';
      avatarNote.textContent = 'PNG, JPG o WebP hasta 2 MB. Aparece en la burbuja y junto a cada respuesta.';

      const avatarFeedback = document.createElement('p');
      avatarFeedback.className = 'hidden text-[11px] leading-relaxed text-amber-700';

      fileInput.addEventListener('change', () => {
        const file = fileInput.files && fileInput.files[0];
        fileInput.value = '';
        avatarFeedback.classList.add('hidden');

        if (!file) return;

        if (file.size > 2 * 1024 * 1024) {
          avatarFeedback.textContent = 'La imagen pesa más de 2 MB. Elige una más liviana, por favor.';
          avatarFeedback.classList.remove('hidden');
          return;
        }

        avatarFeedback.textContent = 'Subiendo imagen…';
        avatarFeedback.classList.remove('hidden');

        try {
          const data = new FormData();
          data.append('heart', ttsCfgHeart());
          data.append('avatar', file);
          fetch(window.API('/rag/embed-avatar'), { method: 'POST', credentials: 'include', body: data })
            .then((r) => r.json().catch(() => null))
            .then((body) => {
              if (body && body.success && body.data && body.data.avatar_url) {
                cfg.avatar_url = body.data.avatar_url;
                saveTtsCfg(cfg);
                renderPreview();
                avatarFeedback.classList.add('hidden');
              } else {
                avatarFeedback.textContent = (body && typeof body.error === 'string' && body.error)
                  || 'No pudimos guardar la imagen ahora mismo. Inténtalo más tarde, por favor.';
              }
            })
            .catch(() => {
              avatarFeedback.textContent = 'No pudimos subir la imagen ahora mismo. El resto de la configuración sigue funcionando.';
            });
        } catch (_) {
          avatarFeedback.textContent = 'No pudimos subir la imagen ahora mismo. El resto de la configuración sigue funcionando.';
        }
      });

      avatarRow.append(preview, uploadLabel, removeBtn);

      // ---- Color de acento (selector + hex sincronizados) ----
      const colorRow = document.createElement('div');
      colorRow.className = 'flex items-center gap-2';
      const colorPick = document.createElement('input');
      colorPick.type = 'color';
      colorPick.value = cfg.accent;
      colorPick.className = 'h-8 w-10 cursor-pointer rounded border border-slate-300 bg-white p-0.5';
      colorPick.setAttribute('aria-label', 'Color de acento del chat');
      const colorText = document.createElement('input');
      colorText.type = 'text';
      colorText.value = cfg.accent;
      colorText.maxLength = 7;
      colorText.className = 'w-24 rounded-lg border border-slate-300 bg-white px-2 py-1.5 text-xs font-mono text-slate-700 focus:border-brand-500 focus:outline-none';
      colorText.setAttribute('aria-label', 'Color de acento en hexadecimal');
      const colorLabel = document.createElement('span');
      colorLabel.className = 'text-[11px] leading-relaxed text-slate-500';
      colorLabel.textContent = 'Color de acento';
      colorRow.append(colorPick, colorText, colorLabel);

      function applyAccent(value) {
        if (!/^#[0-9a-fA-F]{6}$/.test(value)) return;
        cfg.accent = value.toLowerCase();
        colorPick.value = cfg.accent;
        colorText.value = cfg.accent;
        saveTtsCfg(cfg);
        if (onChange) onChange();
      }
      colorPick.addEventListener('input', () => applyAccent(colorPick.value));
      colorText.addEventListener('change', () => applyAccent(colorText.value.trim()));

      // ---- Posición (izquierda / derecha) ----
      const sideRow = document.createElement('div');
      sideRow.className = 'flex flex-wrap items-center gap-3';
      const sideLabel = document.createElement('span');
      sideLabel.className = 'text-[11px] leading-relaxed text-slate-500';
      sideLabel.textContent = 'Posición del chat:';
      sideRow.append(sideLabel);

      for (const [value, label] of [['left', 'Izquierda'], ['right', 'Derecha']]) {
        const option = document.createElement('label');
        option.className = 'inline-flex cursor-pointer select-none items-center gap-1.5 text-xs text-slate-700';
        const radio = document.createElement('input');
        radio.type = 'radio';
        radio.name = 'embed-bot-position';
        radio.value = value;
        radio.className = 'h-3.5 w-3.5 accent-brand-600';
        radio.checked = cfg.position === value;
        radio.addEventListener('change', () => {
          if (!radio.checked) return;
          cfg.position = value;
          saveTtsCfg(cfg);
          if (onChange) onChange();
        });
        option.append(radio, document.createTextNode(label));
        sideRow.append(option);
      }

      renderPreview();
      box.append(head, avatarRow, avatarNote, avatarFeedback, colorRow, sideRow);

      // Refresco autoritativo del servidor (corrige valores en caliente sin
      // bloquear el panel; si falla, el caché local ya pintó todo).
      refreshTtsCfg().then((fresh) => {
        if (!fresh) return;
        cfg.accent = fresh.accent;
        cfg.position = fresh.position;
        cfg.avatar_url = fresh.avatar_url;
        colorPick.value = cfg.accent;
        colorText.value = cfg.accent;
        for (const radio of sideRow.querySelectorAll('input[name="embed-bot-position"]')) {
          radio.checked = radio.value === cfg.position;
        }
        renderPreview();
      });

      return box;
    }

    // ---- Demo en vivo del chat corporativo ----
    // Cache-busting del JS del widget: sube la versión al cambiar el archivo
    // para que los navegadores de los visitantes no queden con el viejo.
    const CORPORATE_CHAT_JS_V = '20261020e';
    // Monta el widget con EXACTAMENTE los mismos parámetros documentados en
    // el snippet de este instructivo (per-tarjeta incluye data-source-id; el
    // global no). Segundo clic lo retira de la vista; el teardown completo
    // ocurre al recargar la página.
    let lastDemoCfg = null;

    function mountCorporateChatDemo(cfg) {
      var existing = document.querySelector('[data-cc-demo-host]');
      if (existing) {
        existing.remove();
        var oldScript = document.querySelector('script[data-cc-demo]');
        if (oldScript) oldScript.remove();
        lastDemoCfg = null;
        return false; // se quitó
      }
      var s = document.createElement('script');
      s.src = cfg.apiBase + '/embed/corporate-chat.js?v=' + CORPORATE_CHAT_JS_V;
      s.setAttribute('data-api-base', cfg.apiBase);
      s.setAttribute('data-heart', cfg.heart);
      s.setAttribute('data-owner-id', cfg.ownerId);
      if (cfg.title) s.setAttribute('data-title', cfg.title);
      if (cfg.sourceId) s.setAttribute('data-source-id', cfg.sourceId);
      s.setAttribute('data-cc-demo', '1');
      document.body.appendChild(s);
      lastDemoCfg = cfg;
      // Marca el host que el widget crea para poder retirarlo con el toggle.
      var tryMark = function () {
        var host = document.querySelector('[data-corporate-chat]');
        if (host) {
          host.setAttribute('data-cc-demo-host', '1');
        } else {
          setTimeout(tryMark, 150);
        }
      };
      tryMark();
      return true; // se montó
    }

    // Re-monta el demo con config FRESCA (voz/apariencia recién guardadas):
    // el widget solo lee su configuración al inicializarse, así que los
    // cambios del panel no se veían hasta recargar la página.
    function remountCorporateChatDemo() {
      if (!lastDemoCfg || !document.querySelector('[data-cc-demo-host]')) return;
      const cfg = lastDemoCfg;
      mountCorporateChatDemo(cfg); // retira
      mountCorporateChatDemo(cfg); // monta de nuevo: re-fetchea embed-config
    }

    function buildChatDemoButton(cfg) {
      const box = document.createElement('div');
      box.className = 'flex flex-wrap items-center gap-2';
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'rounded-lg border border-brand-600 px-3 py-1.5 text-xs font-semibold text-brand-700 transition hover:bg-brand-50';
      btn.textContent = 'Ver demo del chat';
      btn.setAttribute('aria-label', 'Abrir aquí el chat corporativo en vivo con este mismo código');
      btn.addEventListener('click', () => {
        const mounted = mountCorporateChatDemo(cfg);
        btn.textContent = mounted ? 'Quitar demo' : 'Ver demo del chat';
      });
      const hint = document.createElement('p');
      hint.className = 'text-[11px] text-slate-500';
      hint.textContent = 'Abre aquí mismo el chat que verían tus visitantes, con este mismo código. Las respuestas consumen créditos de esta cuenta.';
      box.append(btn, hint);
      return box;
    }

    // ---- Demo en vivo del ícono de WhatsApp: replica EXACTO el pill del
    // snippet (abajo a la derecha) y al tocarlo abre el chat real por wa.me.
    // Hablando en el chat consigo mismo prueban el bot (single-number
    // testing); desde otro teléfono se prueba el rol visitante.
    function buildWspDemoButton(waLink) {
      const box = document.createElement('div');
      box.className = 'flex flex-wrap items-center gap-2';

      let mounted = null;
      const unmount = () => {
        document.querySelectorAll('[data-wsp-demo]').forEach((el) => el.remove());
        mounted = null;
      };

      const mount = () => {
        unmount();
        const holder = document.createElement('div');
        holder.setAttribute('data-wsp-demo', '1');
        const badge = document.createElement('span');
        badge.setAttribute('aria-hidden', 'true');
        badge.style.cssText = 'position:fixed;bottom:72px;right:12px;z-index:9998;background:#0f172a;color:#ffffff;'
          + 'font:600 10px/1 system-ui,sans-serif;padding:5px 8px;border-radius:6px;';
        badge.textContent = 'DEMO · toca el ícono';
        const pill = document.createElement('a');
        pill.href = waLink;
        pill.target = '_blank';
        pill.rel = 'noopener';
        pill.setAttribute('aria-label', 'Chatea con el asistente por WhatsApp (demo)');
        pill.style.cssText = 'position:fixed;bottom:20px;right:20px;z-index:9998;display:flex;align-items:center;gap:8px;'
          + 'background:#25D366;color:#ffffff;text-decoration:none;font-family:system-ui,sans-serif;font-size:14px;'
          + 'font-weight:600;padding:12px 18px;border-radius:9999px;box-shadow:0 4px 14px rgba(0,0,0,.25);';
        const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
        svg.setAttribute('width', '20');
        svg.setAttribute('height', '20');
        svg.setAttribute('viewBox', '0 0 24 24');
        svg.setAttribute('aria-hidden', 'true');
        const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
        path.setAttribute('fill', '#ffffff');
        path.setAttribute('d', 'M12 2a10 10 0 0 0-8.6 15.1L2 22l5-1.3A10 10 0 1 0 12 2zm0 2a8 8 0 1 1-4.1 14.9l-.4-.2-2.9.8.8-2.8-.2-.4A8 8 0 0 1 12 4zm-3 4.5c-.3 0-.6.1-.8.6-.3.5-.6 1.3-.2 2.4.5 1.1 1.7 2.8 3.6 4.1 1.6 1.1 2.8 1.4 3.4 1.5.6.1 1.2 0 1.6-.3.4-.3.8-.9 1-1.3.1-.4.1-.7 0-.9-.1-.2-.3-.3-.6-.5l-1.5-.7c-.3-.1-.5-.1-.7.1l-.6.8c-.1.2-.3.2-.5.1-.3-.1-1.1-.5-1.9-1.3-.7-.7-1-1.3-1.2-1.7-.1-.2 0-.4.1-.5l.5-.6c.2-.2.2-.4.1-.6l-.6-1.5c-.2-.4-.4-.4-.6-.4z');
        svg.append(path);
        pill.append(svg, 'WhatsApp');
        holder.append(badge, pill);
        document.body.append(holder);
        return holder;
      };

      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'rounded-lg border border-emerald-600 px-3 py-1.5 text-xs font-semibold text-emerald-700 transition hover:bg-emerald-50';
      btn.textContent = 'Ver demo del ícono WSP';
      btn.setAttribute('aria-label', 'Abrir aquí el ícono de WhatsApp en vivo con este mismo código');
      btn.addEventListener('click', () => {
        if (mounted) {
          unmount();
          btn.textContent = 'Ver demo del ícono WSP';
          return;
        }
        mounted = mount();
        btn.textContent = 'Quitar demo WSP';
      });

      const hint = document.createElement('p');
      hint.className = 'text-[11px] text-slate-500';
      hint.textContent = 'Muestra el ícono tal como lo verían tus visitantes. Al tocarlo abre el WhatsApp real de tu asistente: escribiéndote a ti mismo en ese chat pruebas al bot, y desde otro teléfono pruebas como visitante — la conversa se ve en vivo en tu WhatsApp.';

      box.append(btn, hint);
      return box;
    }

    // Instructivo nivel básico con colores: 3 pasos + snippet copiable.
    function buildInstructive(item, container) {
      const wrap = document.createElement('div');
      wrap.className = 'mt-3 rounded-xl border border-sky-200 bg-sky-50 p-4 space-y-3 text-left';
      const origin = window.location.origin;

      const head = document.createElement('p');
      head.className = 'text-sm font-semibold text-sky-900';
      head.textContent = 'Conecta el chat a tu sitio web (3 pasos)';
      wrap.append(head);

      const steps = [
        ['#2563eb', '1', 'Copia este código (es la llave de tu asistente):'],
        ['#059669', '2', 'Pégalo en tu página, justo antes de </body>. Funciona en cualquier web.'],
        ['#d97706', '3', 'Guarda y recarga tu sitio: verás la burbuja abajo a la izquierda. Tus visitantes preguntan y se responde con ESTA información.'],
      ];
      wrap.append(buildStepRows(steps));

      // Paso 3 · Voz de lectura: la caja es compartida (la misma usa el
      // código global de arriba); una sola fuente de verdad owner+heart.
      wrap.append(buildVoiceControl(() => {
        if (container) container.replaceChildren(buildInstructive(item, container));
      }));

      // La caja "Apariencia del bot" vive SOLO en el instructivo global
      // (la config es por owner+heart, compartida por todas las tarjetas):
      // repetirla por tarjeta duplicaba la misma pantalla.

      const snippet = '<script src="' + origin + '/embed/corporate-chat.js?v=' + CORPORATE_CHAT_JS_V + '"\n'
        + '        data-api-base="' + origin + '"\n'
        + '        data-heart="' + (item.snippet_heart || 'atscv') + '"\n'
        + '        data-owner-id="' + (item.snippet_owner || ((state.user || {}).user || {}).id || '') + '"\n'
        + '        data-title="Asistente ' + (item.host || 'mi sitio') + '"\n'
        + '        data-source-id="' + (item.source_id || '') + '"><' + '/script>';
      const pre = document.createElement('pre');
      pre.className = 'rounded-lg bg-slate-900 p-3 text-[11px] leading-relaxed text-emerald-200 overflow-x-auto';
      pre.textContent = snippet;
      wrap.append(pre);

      const actions = document.createElement('div');
      actions.className = 'flex items-center gap-2';
      const copyBtn = document.createElement('button');
      copyBtn.className = 'rounded-lg bg-brand-600 px-3 py-1.5 text-xs font-semibold text-white transition hover:bg-brand-700';
      copyBtn.textContent = 'Copiar código';
      copyBtn.addEventListener('click', () => {
        navigator.clipboard.writeText(snippet.replace(/\\n/g, '\n')).then(() => {
          copyBtn.textContent = '¡Copiado!';
          setTimeout(() => { copyBtn.textContent = 'Copiar código'; }, 2000);
        }).catch(() => { copyBtn.textContent = 'Copia manual'; });
      });
      const note = document.createElement('p');
      note.className = 'text-[11px] text-slate-500';
      note.textContent = 'Los créditos los consume esta cuenta (data-owner-id). La burbuja se oculta sola si la cuenta no tiene saldo.';
      actions.append(copyBtn, note);
      wrap.append(actions);
      wrap.append(buildChatDemoButton({
        apiBase: origin,
        heart: item.snippet_heart || 'atscv',
        ownerId: item.snippet_owner || ((state.user || {}).user || {}).id || '',
        title: 'Asistente ' + (item.host || 'mi sitio'),
        sourceId: item.source_id || '',
      }));
      return wrap;
    }

    async function fetchSourceText(sourceId) {
      const r = await fetch(window.API('/rag/sources/text?id=') + encodeURIComponent(sourceId) + '&heart=' + encodeURIComponent('atscv'), {
        headers: authHeaders(), credentials: 'include'
      });
      const d = await r.json();
      if (d.success && d.data) return String(d.data.text || '');
      throw new Error(d.error || 'No pudimos leer el contenido.');
    }

    // ---- Ctrl+V: pegar capturas de pantalla directamente ----
    // Misma mecánica que el SPA (documents.js): cualquier imagen pegada va
    // por el pipeline existente (extracción client-side -> /documents/ingest
    // al RAG del corazón). El texto pegado se deja intacto.
    (function initClipboardPaste() {
      let extracting = false;
      document.addEventListener('paste', async (event) => {
        const items = event.clipboardData && event.clipboardData.items;
        if (!items) return;

        let file = null;
        for (const item of items) {
          if (item.kind === 'file' && item.type && item.type.startsWith('image/')) {
            file = item.getAsFile();
            break;
          }
        }
        if (!file || extracting) return;

        extracting = true;
        event.preventDefault();
        const name = 'captura-' + Date.now() + '.png';
        showCaptureBox('Leyendo la captura pegada (' + name + ')…');
        try {
          const extractMod = await import('../extract/index.js?v=4');
          const { text } = await extractMod.extract(file, () => {});
          const clean = String(text || '').trim();
          if (!clean) {
            clearActiveCapture();
            showError('La captura no tiene texto legible. Prueba con una imagen más nítida.');
            return;
          }
          const fd = new FormData();
          fd.append('text', clean);
          fd.append('source_type', 'image');
          fd.append('original_filename', name);
          fd.append('heart', localStorage.getItem('heart_id') || 'atscv');
          const r = await fetch(window.API('/documents/ingest'), {
            method: 'POST',
            headers: { Accept: 'application/json' },
            credentials: 'include',
            body: fd
          });
          const d = await r.json();
          if (!r.ok || !d.success) {
            throw new Error((d.error && (d.error.message || d.error)) || 'No pudimos guardar la captura.');
          }
          clearActiveCapture();
          showCaptureBox('Captura pegada y guardada en tu RAG (' + (d.data && d.data.chunks ? d.data.chunks + ' fragmentos' : 'lista') + '). Estará disponible para el chat.');
          setTimeout(hideCaptureBox, 4000);
          renderSourceList();
        } catch (err) {
          clearActiveCapture();
          showError('No pudimos procesar la captura: ' + (err && err.message || err));
        } finally {
          extracting = false;
        }
      });
    })();

    // ---- Confirmación de eliminación (modal) ----
    let deleteModal = null;
    function ensureDeleteModal() {
      if (deleteModal) return;
      deleteModal = document.createElement('div');
      deleteModal.className = 'hidden fixed inset-0 z-50 items-center justify-center bg-slate-900/60 p-4';
      deleteModal.innerHTML = '<div class="w-full max-w-md rounded-2xl bg-white p-6 shadow-2xl">'
        + '<p id="delete-title" class="text-base font-semibold text-slate-900"></p>'
        + '<p id="delete-info" class="mt-2 text-xs leading-relaxed text-slate-500"></p>'
        + '<div class="mt-5 flex justify-end gap-2">'
        + '<button id="delete-cancel" class="rounded-xl px-4 py-2 text-sm font-medium text-slate-600 hover:bg-slate-100 transition">Cancelar</button>'
        + '<button id="delete-accept" class="rounded-xl bg-rose-600 px-4 py-2 text-sm font-semibold text-white hover:bg-rose-700 transition">Eliminar</button>'
        + '</div></div>';
      document.body.appendChild(deleteModal);
      deleteModal.querySelector('#delete-cancel').addEventListener('click', hideDeleteModal);
    }
    function hideDeleteModal() {
      deleteModal.classList.add('hidden');
      deleteModal.classList.remove('flex');
    }

    // ---- Perfil: ya no es un modal aparte — vive como vista propia en la
    // menú del avatar (user-menu-profile). Mismas rutas /profile que el SPA
    // principal: PUT /profile (nombre + teléfono/RUT opcionales), POST/DELETE
    // /profile/avatar (foto; POST re-codifica por GD a lo más 256px, así que
    // nunca llega EXIF ni metadatos al disco) y GET /avatar/{id} (servicio
    // autenticado: la foto de perfil es un dato personal, no una URL
    // pública). El correo es de solo lectura: la plataforma no lo cambia
    // desde aquí. ----
    function perfilUser() {
      return ((state.user || {}).user) || state.user || {};
    }

    function perfilNotice(kind, message) {
      const ok = $('profile-ok');
      const err = $('profile-error');
      if (!ok || !err) return;
      ok.classList.toggle('hidden', kind !== 'ok');
      err.classList.toggle('hidden', kind !== 'err');
      (kind === 'ok' ? ok : err).textContent = message;
    }

    async function perfilRequest(path, options) {
      // window.API(): en la topología de 2-servidores la llamada tiene que
      // irse al origen del backend, no al del front (que no tiene estas
      // rutas y respondería 405).
      const response = await fetch(window.API(path), Object.assign({ credentials: 'include' }, options));
      let data = null;
      try { data = await response.json(); } catch (_) { /* respuesta no JSON: cae al mensaje por defecto */ }
      if (!response.ok) {
        const message = data && data.error && data.error.message
          ? data.error.message
          : (data && typeof data.error === 'string' ? data.error : '');
        throw new Error(message || 'No pudimos completar la acción. Inténtalo nuevamente en un momento, por favor.');
      }
      return data;
    }

    // Círculo de identidad (módulo compartido con el SPA principal y el
    // admin): foto cuando existe, iniciales de color determinístico si no.
    async function renderPerfilAvatar() {
      const host = $('profile-avatar');
      if (!host) return;
      try {
        const m = await import('../avatar.js?v=2');
        host.replaceChildren(m.avatarNode(perfilUser(), 'lg'));
      } catch (_) { /* sin círculo: el formulario sigue siendo usable */ }
    }

    function populatePerfilPanel() {
      const u = perfilUser();
      const nameInput = $('profile-name');
      if (nameInput) nameInput.value = u.name || '';
      const emailInput = $('profile-email');
      if (emailInput) emailInput.value = u.email || '';
      const phoneInput = $('profile-phone');
      if (phoneInput) phoneInput.value = u.phone || '';
      const rutInput = $('profile-rut');
      if (rutInput) rutInput.value = u.rut || '';
      const removeBtn = $('profile-avatar-remove');
      if (removeBtn) removeBtn.classList.toggle('hidden', !u.avatar);
      renderPerfilAvatar();
      loadNotifyPrefs();
      syncWspSwitchState();
      maybeOfferWspPhone();
    }

    // Preferencias de notificación (NotMail / NotWsp): mismos endpoints que
    // el SPA principal (GET/PUT /profile/notifications). Ausencia de
    // preferencia = habilitado; el servidor valida los canales switchables,
    // aquí solo se refleja el estado.
    async function loadNotifyPrefs() {
      const mailToggle = $('notify-mail-toggle');
      const wspToggle = $('notify-wsp-toggle');
      if (!mailToggle && !wspToggle) return;
      try {
        const data = await perfilRequest('/profile/notifications');
        const prefs = data && data.data && data.data.prefs ? data.data.prefs : {};
        if (mailToggle) mailToggle.checked = prefs.NotMail !== false;
        if (wspToggle) wspToggle.checked = prefs.NotWsp !== false;
        // Re-aplica el gate sin-teléfono DESPUÉS de los prefs: sin esto el
        // fetch async devolvía el switch a ON aunque no hubiera teléfono.
        syncWspSwitchState();
      } catch (_) { /* sin preferencias visibles: quedan por defecto (ON) */ }
    }

    function wireNotifyToggle(toggleId, channel) {
      const toggle = $(toggleId);
      if (!toggle) return;
      toggle.addEventListener('change', async function () {
        const next = toggle.checked;
        toggle.disabled = true;

        // Activar WhatsApp exige un número REGISTRADO en WhatsApp: la
        // verificación corre ANTES de guardar la preferencia. Apagar no
        // requiere verificación (opt-out siempre disponible).
        if (channel === 'NotWsp' && next) {
          let check = null;
          try { check = await verifyWspPhone(perfilUser().phone || ''); } catch (_) { check = { valid: false, verified: 0 }; }
          if (!check.valid) {
            toggle.checked = false;
            toggle.disabled = false;
            perfilNotice('err', check.verified === 0
              ? 'No pudimos verificar tu teléfono con WhatsApp ahora (el servicio no respondió). Inténtalo en un momento, por favor.'
              : 'Tu teléfono no corresponde a una cuenta válida de WhatsApp. Revísalo en tu perfil (ej: +56 9 1234 5678).');
            return;
          }
        }

        try {
          await perfilRequest('/profile/notifications', {
            method: 'PUT',
            headers: Object.assign({ 'Content-Type': 'application/json' }, authHeaders()),
            body: JSON.stringify({ [channel]: next })
          });
          perfilNotice('ok', 'Preferencia guardada.');
        } catch (e) {
          toggle.checked = !next;
          perfilNotice('err', e.message || 'No pudimos guardar tu preferencia ahora. Inténtalo de nuevo en un momento.');
        } finally {
          toggle.disabled = false;
        }
      });
    }

    // WhatsApp sin teléfono (R: switches del panel): sin users.phone el
    // switch NotWsp queda deshabilitado y se ofrece el teléfono UNA vez por
    // usuario (localStorage por user id — nunca una interrupción repetida).
    // El modal explica el beneficio sin presión; guardar usa el mismo
    // PUT /profile y las mismas validaciones que el formulario del perfil.
    function perfilHasPhone() {
      const u = perfilUser();
      return !!(u.phone && String(u.phone).trim() !== '');
    }

    function syncWspSwitchState() {
      const wsp = $('notify-wsp-toggle');
      if (!wsp) return;
      const hasPhone = perfilHasPhone();
      wsp.disabled = !hasPhone;
      if (!hasPhone) wsp.checked = false;
      const hint = $('notify-wsp-need-phone');
      if (hint) hint.classList.toggle('hidden', hasPhone);
    }

    function wspModalSeenKey() {
      const u = perfilUser();
      return 'ld:wsp-phone-modal-seen:' + (u.id || 'anon');
    }

    function maybeOfferWspPhone() {
      if (perfilHasPhone()) return;
      let seen = false;
      try { seen = localStorage.getItem(wspModalSeenKey()) === '1'; } catch (_) { /* storage bloqueado: no mostrar */ return; }
      if (seen) return;
      try { localStorage.setItem(wspModalSeenKey(), '1'); } catch (_) { /* no crítico */ }
      showWspPhoneModal();
    }

    function showWspPhoneModal() {
      const modal = $('wsp-phone-modal');
      if (!modal) return;
      const input = $('wsp-phone-input');
      const err = $('wsp-phone-error');
      if (input) input.value = perfilUser().phone || '';
      if (err) err.classList.add('hidden');
      modal.classList.remove('hidden');
      modal.classList.add('flex');
      if (input) { try { input.focus(); } catch (_) { /* sin focus: sigue usable */ } }
    }

    function hideWspPhoneModal() {
      const modal = $('wsp-phone-modal');
      if (!modal) return;
      modal.classList.add('hidden');
      modal.classList.remove('flex');
    }

    // Verificación con el gateway OpenWA (contacts/check): el número debe
    // ser una cuenta de WhatsApp registrada para activar NotWsp. Responde
    // {valid, verified, reason}; verified=0 es fallo de transporte (gateway
    // caído / engine calentando): NO acusa al número, pide reintento.
    async function verifyWspPhone(phone) {
      const data = await perfilRequest('/profile/verify-wsp', {
        method: 'POST',
        headers: Object.assign({ 'Content-Type': 'application/json' }, authHeaders()),
        body: JSON.stringify({ phone: phone || '' })
      });
      return data && data.data ? data.data : { valid: false, verified: 0, reason: 'transport' };
    }

    // El anillo latiente sobre el campo teléfono (mismo accent del scanner).
    function highlightPhoneField() {
      const phoneInput = $('profile-phone');
      if (!phoneInput) return;
      try { phoneInput.scrollIntoView({ behavior: 'smooth', block: 'center' }); } catch (_) { /* sin scroll suave */ }
      phoneInput.classList.remove('ld-phone-pulse');
      void phoneInput.offsetWidth; // reinicia la animación si ya estaba aplicada
      phoneInput.classList.add('ld-phone-pulse');
      try { phoneInput.focus({ preventScroll: true }); } catch (_) { /* sin focus forzado */ }
      setTimeout(function () { phoneInput.classList.remove('ld-phone-pulse'); }, 4600);
    }

    function initPerfilPanel() {
      if (initPerfilPanel.wired) return;
      const form = $('profile-form');
      const fileInput = $('profile-avatar-input');
      if (!form || !fileInput) return;
      initPerfilPanel.wired = true;

      $('profile-avatar-pick').addEventListener('click', function () { fileInput.click(); });

      wireNotifyToggle('notify-mail-toggle', 'NotMail');
      wireNotifyToggle('notify-wsp-toggle', 'NotWsp');
      wireWspPhoneModal();

      fileInput.addEventListener('change', async function () {
        const file = fileInput.files && fileInput.files[0];
        fileInput.value = ''; // permite reelegir el mismo archivo tras un reintento
        if (!file) return;
        if (file.size > 2 * 1024 * 1024) {
          perfilNotice('err', 'La foto pesa más de 2 MB. Elige una más liviana: con una de hasta 2 MB queda nítida.');
          return;
        }
        perfilNotice('ok', 'Subiendo tu foto…');
        const body = new FormData();
        body.append('avatar', file);
        try {
          const data = await perfilRequest('/profile/avatar', { method: 'POST', body });
          const url = data && data.data && data.data.avatar ? data.data.avatar : null;
          // Cache-bust: la URL del avatar no cambia entre fotos, así que sin
          // este parámetro el navegador podría mostrar la anterior desde su
          // caché (el círculo del chat también la lee de aquí).
          const busted = url ? url + '?v=' + Date.now() : null;
          if (state.user && state.user.user) state.user.user.avatar = busted;
          else if (state.user) state.user.avatar = busted;
          populatePerfilPanel();
          renderHeaderAvatar(); // la foto nueva aparece en el menú sin recargar
          perfilNotice('ok', 'Foto actualizada. La verás en tus conversaciones.');
        } catch (e) {
          perfilNotice('err', e.message);
        }
      });

      $('profile-avatar-remove').addEventListener('click', async function () {
        try {
          await perfilRequest('/profile/avatar', { method: 'DELETE' });
          if (state.user && state.user.user) state.user.user.avatar = null;
          else if (state.user) state.user.avatar = null;
          populatePerfilPanel();
          renderHeaderAvatar(); // vuelve a las iniciales también en el menú
          perfilNotice('ok', 'Foto quitada. Ahora mostramos tus iniciales.');
        } catch (e) {
          perfilNotice('err', e.message);
        }
      });

      // Danger zone: permanent account deletion. Shares the SAME modal
      // module as the main SPA (confirmed by typing the literal "BORRAR";
      // matching the backend contract) and the optional reason field.
      // On success the account no longer exists and the server has already
      // cleared the auth cookies, so the session is invalid by definition:
      // reuse the session reset used by the logout handler above (clear the
      // localStorage JWT and reload to the ley-datos gate page). That reload
      // is not SPA navigation — it is the cleanest way to drop every
      // login-bound widget (banner, balance, history) of a vanished account.
      $('profile-delete-account').addEventListener('click', async function () {
        try {
          const modal = await import('../delete-account-modal.js?v=1');
          modal.showDeleteAccountModal({
            onConfirm: async function (confirmValue, reason) {
              try {
                await perfilRequest('/account/delete', {
                  method: 'POST',
                  headers: authHeaders(),
                  body: JSON.stringify({
                    confirm: confirmValue,
                    // Optional; empty/absent means "skipped" (backend stores NULL).
                    ...(reason !== '' ? { reason: reason } : {})
                  })
                });
              } catch (e) {
                perfilNotice('err', e.message);
                throw e;
              }

              // Session reset after the account vanished: mirror the logout
              // handler (session-banner/gate toggles are pointless before an
              // immediate reload, so just clear the JWT and go to the gate).
              try { localStorage.removeItem('jwt'); } catch (_) { /* no crítico */ }
              window.location.href = 'index.html';
            }
          });
        } catch (e) {
          perfilNotice('err', 'No pudimos abrir la ventana de confirmación. Inténtalo nuevamente, por favor.');
        }
      });

      // RUT chileno (módulo 11, R1.5): duplicado deliberado del isValidRutCl
      // privado de wallet.js (ese módulo no lo exporta y este panel es un
      // script inline); espeja la regla del servidor (App\Core\RutValidator)
      // para avisar antes de enviar. El servidor sigue siendo la autoridad.
      function perfilIsValidRut(value) {
        const clean = String(value || '').toUpperCase().replace(/[\s.\-]/g, '');
        const match = clean.match(/^(\d{7,8})([\dK])$/);
        if (!match) return false;
        let sum = 0;
        let multiplier = 2;
        for (const d of match[1].split('').reverse()) {
          sum += Number(d) * multiplier;
          multiplier = multiplier === 7 ? 2 : multiplier + 1;
        }
        const remainder = 11 - (sum % 11);
        const expected = remainder === 11 ? '0' : remainder === 10 ? 'K' : String(remainder);
        return match[2] === expected;
      }

      // Teléfono (R1.5): espejo de la regla del servidor — se limpian
      // espacios/guiones/paréntesis y debe quedar "+" opcional + 8..12
      // dígitos. Se guarda el texto tal cual (recortado, máx. 24).
      function perfilPhoneProblem(value) {
        const trimmed = value.trim();
        if (trimmed === '') return null;
        const digits = trimmed.replace(/[\s\-()]/g, '');
        if (!/^\+?\d{8,12}$/.test(digits)) return 'El teléfono no parece válido: escribe entre 8 y 12 dígitos, con o sin +56 (ej: +56 9 1234 5678).';
        if (trimmed.length > 24) return 'El teléfono es demasiado largo (máximo 24 caracteres). Revísalo e inténtalo nuevamente.';
        return null;
      }

      // Modal WhatsApp-phone: validación con la MISMA regla del formulario
      // (perfilPhoneProblem) y guardado por el MISMO endpoint (PUT /profile),
      // así el teléfono queda idéntico venga del modal o del formulario.
      function wireWspPhoneModal() {
        const form = $('wsp-phone-form');
        const modal = $('wsp-phone-modal');
        if (!form || !modal || wireWspPhoneModal.wired) return;
        wireWspPhoneModal.wired = true;

        $('wsp-phone-later').addEventListener('click', hideWspPhoneModal);

        // Clic fuera de la tarjeta cierra (equivale a "Ahora no").
        modal.addEventListener('click', function (event) {
          if (event.target === modal) hideWspPhoneModal();
        });

        // El acceso manual (botón del switch sin teléfono) abre el modal:
        // siempre es decisión de la persona, nunca repetición automática.
        const needPhone = $('notify-wsp-need-phone');
        if (needPhone) needPhone.addEventListener('click', showWspPhoneModal);

        form.addEventListener('submit', async function (event) {
          event.preventDefault();
          const input = $('wsp-phone-input');
          const err = $('wsp-phone-error');
          const saveButton = $('wsp-phone-save');
          const phone = input ? input.value.trim() : '';
          const problem = perfilPhoneProblem(phone);
          if (problem) {
            if (err) { err.textContent = problem; err.classList.remove('hidden'); }
            return;
          }
          // Verificación OpenWA ANTES de guardar: el número debe ser una
          // cuenta de WhatsApp real; si el gateway no responde, reintento
          // (nunca se acusa al número por un fallo de transporte).
          if (saveButton) { saveButton.disabled = true; saveButton.textContent = 'Verificando…'; }
          let check;
          try {
            check = await verifyWspPhone(phone);
          } catch (_) {
            check = { valid: false, verified: 0 };
          }
          if (!check.valid) {
            if (saveButton) { saveButton.disabled = false; saveButton.textContent = 'Guardar y activar'; }
            if (err) {
              err.textContent = check.verified === 0
                ? 'No pudimos verificar tu teléfono con WhatsApp ahora (el servicio no respondió). Inténtalo en un momento, por favor.'
                : 'Ese número no corresponde a una cuenta válida de WhatsApp. Revisa que esté bien escrito (ej: +56 9 1234 5678) o elige "Ahora no".';
              err.classList.remove('hidden');
            }
            return;
          }
          if (saveButton) { saveButton.disabled = true; saveButton.textContent = 'Guardando…'; }
          try {
            const name = ($('profile-name') ? $('profile-name').value : '').trim();
            const rut = ($('profile-rut') ? $('profile-rut').value : '').trim();
            const data = await perfilRequest('/profile', {
              method: 'PUT',
              headers: Object.assign({ 'Content-Type': 'application/json' }, authHeaders()),
              body: JSON.stringify({ name, phone, rut })
            });
            const updated = data && data.data && data.data.user ? data.data.user : null;
            if (updated) {
              if (state.user && state.user.user) state.user.user = updated;
              else state.user = updated;
            }
            populatePerfilPanel();
            hideWspPhoneModal();
            highlightPhoneField();
            perfilNotice('ok', 'Listo: te avisaremos por WhatsApp a este teléfono.');
          } catch (e) {
            if (err) { err.textContent = e.message || 'No pudimos guardar tu teléfono. Inténtalo nuevamente.'; err.classList.remove('hidden'); }
          } finally {
            if (saveButton) { saveButton.disabled = false; saveButton.textContent = 'Guardar y activar'; }
          }
        });
      }

      form.addEventListener('submit', async function (event) {
        event.preventDefault();
        const saveButton = $('profile-save');
        const name = ($('profile-name') ? $('profile-name').value : '').trim();
        const phone = ($('profile-phone') ? $('profile-phone').value : '');
        const rut = ($('profile-rut') ? $('profile-rut').value : '').trim();
        if (name.length < 2) {
          perfilNotice('err', 'Tu nombre puede tener entre 2 y 100 caracteres: escribe el que quieras mostrar.');
          return;
        }
        const phoneProblem = perfilPhoneProblem(phone);
        if (phoneProblem) {
          perfilNotice('err', phoneProblem);
          return;
        }
        // RUT vacío = sin dato; solo valida cuando la persona escribió algo.
        if (rut !== '' && !perfilIsValidRut(rut)) {
          perfilNotice('err', 'El RUT no parece válido: revisa el dígito verificador (ej: 12.345.678-5).');
          return;
        }
        if (saveButton) { saveButton.disabled = true; saveButton.textContent = 'Guardando…'; }
        try {
          const data = await perfilRequest('/profile', {
            method: 'PUT',
            headers: authHeaders(),
            body: JSON.stringify({ name, phone: phone.trim(), rut })
          });
          const updated = data && data.data && data.data.user ? data.data.user : null;
          if (updated) {
            if (state.user && state.user.user) state.user.user = updated;
            else state.user = updated;
          }
          populatePerfilPanel();
          renderHeaderAvatar(); // el círculo del menú sigue al perfil (nombre → iniciales)
          perfilNotice('ok', 'Guardado: tu perfil quedó actualizado.');
        } catch (e) {
          perfilNotice('err', e.message);
        } finally {
          if (saveButton) { saveButton.disabled = false; saveButton.textContent = 'Guardar cambios'; }
        }
      });
    }

    // ---- Perfil: contraseña y datos de la cuenta (R1) ----
    // Crear contraseña (cuentas de solo enlace mágico) o cambiar la actual.
    // El servidor vuelve a validar todo: esta capa es feedback inmediato y
    // amable, nunca la última palabra. La sesión nunca se cierra al cambiar.
    function passwordNotice(kind, message) {
      const ok = $('password-ok');
      const err = $('password-error');
      if (!ok || !err) return;
      ok.classList.toggle('hidden', kind !== 'ok');
      err.classList.toggle('hidden', kind !== 'err');
      (kind === 'ok' ? ok : err).textContent = message;
    }

    function passwordClientError(hasCurrent, current, next, confirm) {
      if (next.length < 8) return 'La nueva contraseña necesita al menos 8 caracteres.';
      if (next.length > 72) return 'La nueva contraseña no puede superar los 72 caracteres.';
      if (next !== confirm) return 'La nueva contraseña y su confirmación no coinciden. Revísalas con calma y vuelve a escribirlas.';
      if (hasCurrent && next === current) return 'La nueva contraseña es igual a la actual: elige una diferente.';
      return null;
    }

    function passwordApplyHasFlag(hasPassword) {
      const wrap = $('password-current-wrap');
      const hint = $('password-hint');
      if (wrap) wrap.classList.toggle('hidden', !hasPassword);
      if (hint) {
        hint.textContent = hasPassword
          ? 'Puedes cambiar tu contraseña cuando quieras. Tu sesión sigue abierta: no tendrás que entrar de nuevo.'
          : 'Aún no usas contraseña: puedes crear una para entrar también con email y contraseña, además de tu enlace mágico.';
      }
    }

    function passwordFormatDate(iso) {
      if (!iso) return '—';
      const parsed = new Date(iso);
      if (isNaN(parsed.getTime())) return '—';
      return parsed.toLocaleDateString('es-CL', { year: 'numeric', month: 'long', day: 'numeric' });
    }

    function passwordRoleLabel(role) {
      if (role === 'admin') return 'Administrador';
      if (role === 'vendedor') return 'Vendedor';
      return 'Cuenta';
    }

    function passwordFillAccountDetails() {
      const u = perfilUser();
      const since = $('account-since');
      if (since) since.textContent = passwordFormatDate(u.created_at);
      const roleEl = $('account-role');
      if (roleEl) roleEl.textContent = passwordRoleLabel(u.role);
      const statusEl = $('account-status');
      if (statusEl) statusEl.textContent = u.status === 'SUSPENDED' ? 'Suspendida' : 'Activa';
    }

    function populatePasswordCard() {
      passwordApplyHasFlag(!!perfilUser().has_password);
      passwordFillAccountDetails();
    }

    async function submitPasswordChange() {
      const hasCurrent = !!perfilUser().has_password;
      const currentInput = $('password-current');
      const newInput = $('password-new');
      const confirmInput = $('password-confirm');
      const current = currentInput ? currentInput.value : '';
      const next = newInput ? newInput.value : '';
      const confirmValue = confirmInput ? confirmInput.value : '';

      const problem = passwordClientError(hasCurrent, current, next, confirmValue);
      if (problem) {
        passwordNotice('err', problem);
        return;
      }

      const save = $('password-save');
      if (save) { save.disabled = true; save.textContent = 'Actualizando…'; }
      try {
        const body = hasCurrent
          ? { current_password: current, new_password: next }
          : { new_password: next };
        const data = await perfilRequest('/profile/password', {
          method: 'PUT',
          headers: authHeaders(),
          body: JSON.stringify(body)
        });
        const updated = data && data.data && data.data.user ? data.data.user : null;
        if (updated) {
          if (state.user && state.user.user) state.user.user = updated;
          else state.user = updated;
        }
        if (currentInput) currentInput.value = '';
        if (newInput) newInput.value = '';
        if (confirmInput) confirmInput.value = '';
        passwordApplyHasFlag(true);
        passwordNotice('ok', 'Listo: tu contraseña quedó actualizada. Tu sesión sigue abierta, no necesitas entrar de nuevo.');
      } catch (e) {
        passwordNotice('err', e && e.message ? e.message : 'No pudimos actualizar tu contraseña. Inténtalo nuevamente en un momento, por favor.');
      } finally {
        if (save) { save.disabled = false; save.textContent = 'Actualizar contraseña'; }
      }
    }

    function initPasswordCard() {
      if (initPasswordCard.wired) return;
      const form = $('password-form');
      if (!form) return;
      initPasswordCard.wired = true;

      form.addEventListener('submit', function (event) {
        event.preventDefault();
        submitPasswordChange();
      });

      // ---- Password reveal (inline eye icon in each field) ----
      // Replaces the old text-only "Mostrar contraseñas" button (removed
      // from the header): each field carries its own icon button with
      // aria-pressed + swapping aria-label, type="button" so it never
      // submits. Per-element guard — this script repeats sections.
      document.querySelectorAll('button[data-password-eye]').forEach(function (eyeButton) {
        if (eyeButton.dataset.eyeWired) return;
        eyeButton.dataset.eyeWired = '1';
        const field = eyeButton.parentElement.querySelector('input');
        if (!field) return;
        eyeButton.addEventListener('click', function () {
          const willShow = field.type !== 'text';
          field.type = willShow ? 'text' : 'password';
          eyeButton.setAttribute('aria-pressed', willShow ? 'true' : 'false');
          eyeButton.setAttribute('aria-label', willShow ? 'Ocultar contraseña' : 'Mostrar contraseña');
          eyeButton.setAttribute('title', willShow ? 'Ocultar contraseña' : 'Mostrar contraseña');
          const iconEye = eyeButton.querySelector('[data-eye-icon]');
          const iconEyeOff = eyeButton.querySelector('[data-eye-off-icon]');
          if (iconEye) iconEye.classList.toggle('hidden', willShow);
          if (iconEyeOff) iconEyeOff.classList.toggle('hidden', !willShow);
        });
      });

      // ---- Advisory strength meter for the new password ----
      // Limits stay server-side (bcrypt); the meter never blocks anything
      // and its copy is zero-blame: guide, never scold.
      const strengthField = $('password-new');
      const strengthMeter = $('password-strength');
      if (strengthField && strengthMeter && !strengthMeter.dataset.strengthWired) {
        strengthMeter.dataset.strengthWired = '1';
        strengthField.addEventListener('input', function () {
          paintPasswordStrength(strengthField.value || '', strengthMeter);
        });
      }
    }

    // One local heuristic, three levels (same thresholds as the main SPA):
    //   débil  = 8+ chars carrying a letter
    //   media  = 10+ chars with upper + lower + digit
    //   segura = 12+ chars also carrying a symbol
    const PASSWORD_STRENGTH_FILL = { debil: 'bg-rose-400', media: 'bg-amber-400', segura: 'bg-emerald-500' };
    const PASSWORD_STRENGTH_COPY = {
      corta: 'Fortaleza de la contraseña: por empezar. 8+ caracteres, mezcla mayúsculas, minúsculas y números: entre más larga, más segura.',
      debil: 'Fortaleza de la contraseña: débil. Puedes reforzarla agregando mayúsculas, números o algunos caracteres más.',
      media: 'Fortaleza de la contraseña: media. Con 12 o más caracteres y un símbolo queda aún más segura.',
      segura: 'Fortaleza de la contraseña: segura. Bien: entre más larga, más difícil de adivinar.'
    };
    const PASSWORD_STRENGTH_FILLED = { corta: 0, debil: 1, media: 2, segura: 3 };

    function passwordStrength(value) {
      const hasLower = /[a-záéíóúüñ]/.test(value);
      const hasUpper = /[A-ZÁÉÍÓÚÜÑ]/.test(value);
      const hasDigit = /[0-9]/.test(value);
      const hasSymbol = /[^A-Za-z0-9áéíóúüñÁÉÍÓÚÜÑ]/.test(value);
      if (value.length >= 12 && hasUpper && hasLower && hasDigit && hasSymbol) return 'segura';
      if (value.length >= 10 && hasUpper && hasLower && hasDigit) return 'media';
      if (value.length >= 8 && (hasLower || hasUpper)) return 'debil';
      return 'corta';
    }

    function paintPasswordStrength(value, meter) {
      const level = passwordStrength(value);
      const filled = PASSWORD_STRENGTH_FILLED[level] || 0;
      meter.querySelectorAll('[data-strength-seg]').forEach(function (segment, index) {
        const activeColor = index < filled ? PASSWORD_STRENGTH_FILL[level] : null;
        // Reset every level color so moving débil → media → segura never
        // leaves a stale fill behind, then paint the current one.
        Object.keys(PASSWORD_STRENGTH_FILL).forEach(function (levelName) {
          segment.classList.toggle(PASSWORD_STRENGTH_FILL[levelName], activeColor === PASSWORD_STRENGTH_FILL[levelName]);
        });
        segment.classList.toggle('bg-slate-200', !activeColor);
      });
      const text = meter.querySelector('[data-strength-text]');
      if (text) text.textContent = PASSWORD_STRENGTH_COPY[level];
      meter.classList.toggle('hidden', value.length === 0);
    }
    // ---- fin Perfil: contraseña y datos de la cuenta (R1) ----

    // ---- Gestión vendedor (R2) ----
    // Pestaña solo para role='vendedor'. El servidor decide quién la ve
    // (syncGestionVendedorNav se alimenta de /auth/me); los datos se leen
    // lazy al abrir el panel, igual que Billetera o Conversaciones.
    function syncGestionVendedorNav(visible) {
      // La pestaña existe en la nav de escritorio Y en la fila móvil de
      // paneles: una misma decisión de rol para ambas copias, sin lógica
      // nueva — la clase hidden simplemente se aplica a [data-panel].
      document.querySelectorAll('.nav-item[data-panel="gestion-vendedor"]').forEach(function (nav) {
        nav.classList.toggle('hidden', !visible);
      });
    }

    function gestionError(message) {
      const box = $('gestion-vendedor-error');
      if (!box) return;
      box.textContent = message;
      box.classList.toggle('hidden', !message);
    }

    let referralLinkValue = '';

    function renderGestionVendedor(data) {
      const codeEl = $('referral-code');
      if (codeEl) codeEl.textContent = data.code || '—';
      const linkEl = $('referral-link');
      referralLinkValue = data.link || '';
      if (linkEl) linkEl.textContent = referralLinkValue;

      const rows = Array.isArray(data.referrals) ? data.referrals : [];
      const body = $('referrals-body');
      if (body) {
        const rowsHtml = rows.map(function (item) {
          const tr = document.createElement('tr');
          const tdName = document.createElement('td');
          tdName.className = 'px-3 py-3 font-medium text-slate-800';
          tdName.textContent = item.name || '—';
          const tdDate = document.createElement('td');
          tdDate.className = 'px-3 py-3 text-slate-500';
          tdDate.textContent = passwordFormatDate(item.created_at);
          const tdPaid = document.createElement('td');
          tdPaid.className = 'px-3 py-3';
          const badge = document.createElement('span');
          badge.className = item.commission_paid
            ? 'rounded-full bg-emerald-50 px-2.5 py-0.5 text-xs font-medium text-emerald-700'
            : 'rounded-full bg-slate-100 px-2.5 py-0.5 text-xs font-medium text-slate-500';
          badge.textContent = item.commission_paid ? 'Sí' : 'Todavía no';
          tdPaid.append(badge);
          const tdAmount = document.createElement('td');
          tdAmount.className = 'px-3 py-3 text-right font-medium text-slate-800';
          tdAmount.textContent = (item.commission_clp || 0) + ' créditos';
          tr.append(tdName, tdDate, tdPaid, tdAmount);
          return tr;
        });
        body.replaceChildren.apply(body, rowsHtml);
      }
      const empty = $('referrals-empty');
      if (empty) empty.classList.toggle('hidden', rows.length > 0);
      const total = $('referrals-total');
      if (total) total.textContent = (data.total_earned_clp || 0) + ' créditos';
    }

    async function loadGestionVendedor() {
      initGestionVendedor(); // cablea una sola vez el botón de copiar
      gestionError('');
      try {
        let response;
        let data = null;
        try {
          // El enlace debe nacer con el heart de ESTE panel (Ley de Datos
          // 21.719) para que quien se registre quede habilitado aquí —
          // mismo ?heart= que usa el resto del panel (movements, read-all).
          response = await fetch(window.API('/referrals?heart=') + encodeURIComponent(localStorage.getItem('heart_id') || 'atscv'), {
            headers: authHeaders(),
            credentials: 'include'
          });
          data = await response.json();
        } catch (_) {
          // Fallo de red o respuesta no JSON: mensaje humano, nunca el texto
          // técnico del navegador.
          throw new Error('No pudimos cargar tus referidos. Revisa tu conexión e inténtalo nuevamente en un momento, por favor.');
        }
        if (!response.ok || !data || data.success !== true) {
          throw new Error((data && data.error && data.error.message)
            || 'No pudimos cargar tus referidos. Inténtalo nuevamente en un momento, por favor.');
        }
        renderGestionVendedor(data.data || {});
      } catch (e) {
        gestionError(e && e.message ? e.message : 'No pudimos cargar tus referidos. Inténtalo nuevamente en un momento, por favor.');
      }
    }

    function initGestionVendedor() {
      if (initGestionVendedor.wired) return;
      const copyBtn = $('referral-copy');
      if (!copyBtn) return;
      initGestionVendedor.wired = true;
      copyBtn.addEventListener('click', function () {
        if (!referralLinkValue) return;
        navigator.clipboard.writeText(referralLinkValue).then(function () {
          copyBtn.textContent = '¡Copiado!';
          setTimeout(function () { copyBtn.textContent = 'Copiar enlace'; }, 2000);
        }).catch(function () {
          const note = $('referral-copy-note');
          if (note) note.textContent = 'Copia manual: selecciona y copia el enlace de arriba.';
        });
      });
    }
    // ---- fin Gestión vendedor (R2) ----

    // Confirmación de cobro para descargas (mismo patrón visual que el
    // modal de eliminar): reemplaza al window.confirm nativo.
    let downloadModal = null;
    function openDownloadConfirm(totalCredits, onAccept) {
      if (!downloadModal) {
        downloadModal = document.createElement('div');
        downloadModal.className = 'hidden fixed inset-0 z-50 items-center justify-center bg-slate-900/60 p-4';
        downloadModal.innerHTML = '<div class="w-full max-w-md rounded-2xl bg-white p-6 shadow-2xl">'
          + '<p id="dl-modal-title" class="text-base font-semibold text-slate-900">Descargar informe en PDF</p>'
          + '<p id="dl-modal-info" class="mt-2 text-sm leading-relaxed text-slate-600"></p>'
          + '<div class="mt-5 flex justify-end gap-2">'
          + '<button id="dl-cancel" class="rounded-xl px-4 py-2 text-sm font-medium text-slate-600 hover:bg-slate-100 transition">Cancelar</button>'
          + '<button id="dl-accept" class="rounded-xl bg-brand-600 px-4 py-2 text-sm font-semibold text-white hover:bg-brand-700 transition">Descargar</button>'
          + '</div></div>';
        document.body.appendChild(downloadModal);
        downloadModal.querySelector('#dl-cancel').addEventListener('click', () => {
          downloadModal.classList.add('hidden');
          downloadModal.classList.remove('flex');
        });
      }
      downloadModal.querySelector('#dl-modal-info').textContent =
        'Se cobrarán ' + fmt(totalCredits) + ' de tu saldo. El archivo se descarga al instante.';
      const prev = downloadModal.querySelector('#dl-accept');
      const accept = prev.cloneNode(true); // limpia listeners de un uso anterior
      prev.replaceWith(accept);
      accept.disabled = false;
      accept.textContent = 'Descargar';
      accept.addEventListener('click', () => {
        downloadModal.classList.add('hidden');
        downloadModal.classList.remove('flex');
        onAccept();
      });
      downloadModal.classList.remove('hidden');
      downloadModal.classList.add('flex');
    }
    function openDeleteConfirm(item) {
      ensureDeleteModal();
      deleteModal.querySelector('#delete-title').textContent = 'Eliminar "' + (item.title || item.source_id) + '"';
      deleteModal.querySelector('#delete-info').textContent = 'Se borra del RAG con sus embeddings y deja de alimentar el chat de tu sitio web. Esta acción no se puede deshacer.';
      const prev = deleteModal.querySelector('#delete-accept');
      const accept = prev.cloneNode(true); // limpia listeners de una fuente anterior
      prev.replaceWith(accept);
      accept.textContent = 'Eliminar';
      accept.disabled = false;
      accept.addEventListener('click', () => confirmDelete(item));
      deleteModal.classList.remove('hidden');
      deleteModal.classList.add('flex');
    }
    async function confirmDelete(item) {
      const accept = deleteModal.querySelector('#delete-accept');
      accept.disabled = true;
      accept.textContent = 'Eliminando…';
      try {
        const r = await fetch(window.API('/rag/sources'), {
          method: 'DELETE', headers: authHeaders(), credentials: 'include',
          body: JSON.stringify({ sourceId: item.source_id, heart: 'atscv' })
        });
        const d = await r.json();
        if (d.success) {
          delete captureMeta[item.source_id];
          saveCaptureMeta();
          hideDeleteModal();
          renderSourceList();
        } else {
          hideDeleteModal();
          showError(d.error || 'No pudimos eliminar la fuente.');
        }
      } catch (_) {
        hideDeleteModal();
        showError('No pudimos eliminar la fuente.');
      }
    }

    // ---- Conversaciones de visitantes (chat corporativo anónimo) ----
    // Lista + transcripción + borrado de las conversaciones que los
    // visitantes anónimos sostienen con el chat del sitio (cobradas a esta
    // cuenta). Mismo patrón que el historial de análisis: burbujas estilo
    // chat, expandir inline y modal de confirmación con las mismas clases.
    // Pagination: the endpoint pages by 50 (limit/offset + has_more); the
    // "Cargar más" button appends the next page to the list.
    let visitorConvOffset = 0;
    const VISITOR_CONV_PAGE = 50;

    function showVisitorConvError(msg) {
      const el = $('visitor-conv-error');
      el.textContent = msg;
      el.classList.remove('hidden');
    }
    function hideVisitorConvError() {
      $('visitor-conv-error').classList.add('hidden');
    }

    function formatVisitorDate(value) {
      if (!value) return '';
      try {
        return new Date(String(value).replace(' ', 'T') + 'Z').toLocaleString('es-CL');
      } catch (_) {
        return String(value);
      }
    }

    function shortVisitorKey(key) {
      const k = String(key || '');
      return k.length > 10 ? k.slice(0, 10) + '…' : k;
    }

    // ---- Identidad de los participantes (módulo compartido /js/avatar.js)
    // Mismo helper que el SPA principal, el admin y el chat del panel: foto
    // cuando existe (background-image en el círculo) o iniciales sobre un
    // color DETERMINÍSTICO derivado de una semilla estable — nunca un color
    // aleatorio de verdad: la misma persona conserva siempre el mismo
    // color, en todas las vistas y sesiones. Los visitantes del chat
    // corporativo no tienen cuenta ni foto (privacidad): siempre círculo de
    // iniciales, con su clave de visitante como semilla para que conserve
    // el color en todas sus conversaciones. ----
    let avatarModPromise = null;
    function avatarMod() {
      if (!avatarModPromise) {
        avatarModPromise = import('../avatar.js?v=2').catch(function () { return null; });
      }
      return avatarModPromise;
    }

    // Nombre visible de una visitante en las conversaciones (su título).
    function visitorDisplayName(conv) {
      return (conv && conv.title) || 'Visitante';
    }

    async function loadVisitorConversations(append) {
      append = append === true; // guard against truthy non-boolean args (e.g. DOM events)
      hideVisitorConvError();
      const list = $('visitor-conv-list');
      if (!append) {
        $('visitor-conv-empty').classList.add('hidden');
        list.innerHTML = '<p class="text-sm text-slate-500">Cargando conversaciones…</p>';
      }
      try {
        const [r, av] = await Promise.all([
          fetch(window.API('/rag/visitor-conversations?heart=') + encodeURIComponent('atscv')
            + '&limit=' + VISITOR_CONV_PAGE + '&offset=' + visitorConvOffset, {
            headers: authHeaders(), credentials: 'include'
          }),
          avatarMod() // mejor esfuerzo: sin módulo, las filas salen sin círculo
        ]);
        const d = await r.json();
        if (!d.success || !d.data) throw new Error(d.error || 'No pudimos cargar las conversaciones.');
        renderVisitorConversations(d.data.conversations || [], append, d.data.has_more === true, av);
      } catch (e) {
        if (!append) list.innerHTML = '';
        showVisitorConvError('No pudimos cargar las conversaciones de visitantes: ' + (e && e.message || e));
      }
    }

    function renderVisitorConversations(conversations, append, hasMore, avatarModule) {
      const list = $('visitor-conv-list');
      if (append !== true) {
        list.innerHTML = '';
        $('visitor-conv-empty').classList.toggle('hidden', conversations.length !== 0);
      }
      $('visitor-conv-more-wrap').classList.toggle('hidden', hasMore !== true);
      if (conversations.length === 0) return;

      conversations.forEach(function (conv) {
        const card = document.createElement('div');
        card.className = 'rounded-2xl border border-slate-200 bg-white shadow-sm';
        card.dataset.convId = conv.id;
        card.dataset.expanded = '0';

        // Cabecera clicable: mismo patrón de las burbujas del historial
        // (div con role="button" + keydown Enter/Espacio).
        const head = document.createElement('div');
        head.className = 'flex w-full cursor-pointer items-center justify-between gap-3 rounded-2xl px-4 py-3 text-left transition hover:bg-slate-50';
        head.setAttribute('role', 'button');
        head.setAttribute('tabindex', '0');
        head.setAttribute('aria-expanded', 'false');
        head.setAttribute('aria-label', 'Ver la conversación: ' + (conv.title || 'sin título'));

        // Identidad de la visitante: círculo de iniciales con color
        // determinístico (semilla = visitor_key, estable entre todas sus
        // conversaciones). Nunca hay foto: las personas que conversan por
        // el chat del sitio no tienen cuenta en la plataforma.
        const avatarSlot = document.createElement('span');
        avatarSlot.className = 'flex-none';
        if (avatarModule && avatarModule.avatarNode) {
          avatarSlot.append(avatarModule.avatarNode(
            { name: visitorDisplayName(conv), id: conv.visitor_key },
            'md'
          ));
        }

        const titleBox = document.createElement('div');
        titleBox.className = 'min-w-0 flex-1';
        const titleEl = document.createElement('p');
        titleEl.className = 'truncate text-sm font-medium text-slate-800';
        titleEl.textContent = conv.title || 'Conversación sin título';
        const metaEl = document.createElement('p');
        metaEl.className = 'mt-0.5 text-xs text-slate-500';
        metaEl.textContent = (conv.last_message_at ? formatVisitorDate(conv.last_message_at) : formatVisitorDate(conv.created_at))
          + ' · ' + conv.message_count + ' mensaje' + (conv.message_count === 1 ? '' : 's')
          + ' · visitante ' + shortVisitorKey(conv.visitor_key);
        titleBox.appendChild(titleEl);
        titleBox.appendChild(metaEl);

        const actions = document.createElement('span');
        actions.className = 'flex flex-none items-center gap-1';

        // Visitor guard (feature: visitor-guard): "Bloqueado" badge + the
        // Bloquear/Desbloquear toggle. Small, inline with Eliminar; rose
        // only when there is an active block to make it easy to spot.
        const guardBadge = document.createElement('span');
        guardBadge.className = 'hidden rounded-full bg-rose-100 px-2 py-0.5 text-[10px] font-semibold text-rose-700';
        guardBadge.textContent = 'Bloqueado';
        if (conv.blocked === true) {
          guardBadge.classList.remove('hidden');
          const minsLeft = conv.blocked_until
            ? Math.max(0, Math.round((new Date(conv.blocked_until.replace(' ', 'T') + 'Z') - Date.now()) / 60000))
            : null;
          const reason = conv.blocked_reason === 'manual'
            ? 'bloqueado por ti (dueño del sitio)'
            : 'preguntas fuera del tema';
          const restante = conv.blocked_reason === 'auto' && minsLeft !== null && isFinite(minsLeft)
            ? ' · quedan ' + minsLeft + ' min'
            : '';
          guardBadge.textContent = 'Bloqueado: ' + reason + restante;
          guardBadge.title = 'Motivo y tiempo restante del bloqueo de este visitante';
        }

        const guardBtn = document.createElement('button');
        guardBtn.type = 'button';
        guardBtn.className = conv.blocked === true
          ? 'rounded-lg px-2.5 py-1 text-[11px] font-semibold text-slate-600 transition hover:bg-slate-100'
          : 'rounded-lg px-2.5 py-1 text-[11px] font-semibold text-rose-600 transition hover:bg-rose-50';
        guardBtn.textContent = conv.blocked === true ? 'Desbloquear' : 'Bloquear';
        guardBtn.setAttribute('aria-label', conv.blocked === true
          ? 'Desbloquear a este visitante para que pueda volver a conversar'
          : 'Pausar el chat para este visitante hasta que lo desbloquees');
        guardBtn.addEventListener('click', function () {
          toggleVisitorGuard(conv, guardBtn);
        });

        const deleteBtn = document.createElement('button');
        deleteBtn.type = 'button';
        deleteBtn.className = 'rounded-lg px-2.5 py-1 text-[11px] font-semibold text-rose-600 transition hover:bg-rose-50';
        deleteBtn.textContent = 'Eliminar';
        actions.appendChild(guardBadge);
        actions.appendChild(guardBtn);
        actions.appendChild(deleteBtn);

        const chevron = document.createElement('span');
        chevron.className = 'flex-none text-slate-400 transition';
        chevron.textContent = '▾';

        const detailBox = document.createElement('div');
        detailBox.className = 'hidden border-t border-slate-100 px-4 py-3';

        head.appendChild(avatarSlot);
        head.appendChild(titleBox);
        head.appendChild(actions);
        head.appendChild(chevron);
        card.appendChild(head);
        card.appendChild(detailBox);
        list.appendChild(card);

        const toggle = () => toggleVisitorConversation(conv, card, detailBox, chevron);
        head.addEventListener('click', function (e) {
          if (deleteBtn.contains(e.target) || guardBtn.contains(e.target)) return; // Eliminar/Bloquear no expande
          toggle();
        });
        head.addEventListener('keydown', (e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            toggle();
          }
        });
        deleteBtn.addEventListener('click', function () {
          openVisitorConversationDelete(conv);
        });
      });
    }

    async function toggleVisitorConversation(conv, card, detailBox, chevron) {
      const expanded = card.dataset.expanded === '1';
      if (expanded) {
        card.dataset.expanded = '0';
        headAria(card, false);
        detailBox.classList.add('hidden');
        chevron.style.transform = '';
        return;
      }
      card.dataset.expanded = '1';
      headAria(card, true);
      detailBox.classList.remove('hidden');
      chevron.style.transform = 'rotate(180deg)';
      detailBox.innerHTML = '<p class="text-xs text-slate-500">Cargando conversación…</p>';
      try {
        const [r, av] = await Promise.all([
          fetch(window.API('/rag/visitor-conversations?id=') + encodeURIComponent(conv.id) + '&heart=' + encodeURIComponent('atscv'), {
            headers: authHeaders(), credentials: 'include'
          }),
          avatarMod() // mejor esfuerzo: sin módulo, la transcripción sale igual
        ]);
        const d = await r.json();
        if (!d.success || !d.data) throw new Error(d.error || 'No pudimos leer la conversación.');
        renderVisitorTranscript(detailBox, d.data.messages || [], av, conv);
      } catch (e) {
        detailBox.innerHTML = '';
        const p = document.createElement('p');
        p.className = 'text-xs text-amber-700';
        p.textContent = 'No pudimos leer la conversación: ' + (e && e.message || e);
        detailBox.appendChild(p);
      }
    }

    function headAria(card, expanded) {
      const head = card.querySelector('[role="button"]');
      if (head) head.setAttribute('aria-expanded', expanded ? 'true' : 'false');
    }

    // Burbujas de la transcripción: mismas formas que el chat del panel
    // (visitante a la derecha en azul, asistente a la izquierda). Todo va
    // por textContent: las palabras del visitante y la respuesta del modelo
    // nunca tocan innerHTML. La visitante lleva su círculo de iniciales al
    // lado (mismo helper que la lista); el asistente mantiene su lógica de
    // avatar actual, sin cambios.
    function renderVisitorTranscript(detailBox, messages, avatarModule, conv) {
      detailBox.innerHTML = '';
      if (messages.length === 0) {
        const empty = document.createElement('p');
        empty.className = 'text-xs text-slate-500';
        empty.textContent = 'Esta conversación no tiene mensajes.';
        detailBox.appendChild(empty);
        return;
      }
      const wrap = document.createElement('div');
      wrap.className = 'flex flex-col gap-2';
      messages.forEach(function (m) {
        const isUser = m.role === 'user';
        const row = document.createElement('div');
        row.className = 'flex ' + (isUser ? 'justify-end' : 'justify-start');
        const bubble = document.createElement('div');
        bubble.className = isUser
          ? 'max-w-[85%] whitespace-pre-wrap rounded-2xl rounded-br-sm bg-blue-600 px-3.5 py-2.5 text-sm text-white'
          : 'max-w-[85%] whitespace-pre-wrap rounded-2xl rounded-bl-sm border border-slate-200 bg-white px-3.5 py-2.5 text-sm text-slate-800';
        bubble.textContent = m.content;
        row.appendChild(bubble);
        if (isUser && avatarModule && avatarModule.avatarNode) {
          row.appendChild(avatarModule.avatarNode(
            { name: visitorDisplayName(conv), id: conv && conv.visitor_key },
            'sm'
          ));
        }
        wrap.appendChild(row);
      });
      detailBox.appendChild(wrap);
    }

    // Mismo modal de confirmación del borrado de fuentes (ensureDeleteModal):
    // otros textos y otro handler, mismas clases y mismo patrón de limpiar
    // listeners del botón aceptar.
    function openVisitorConversationDelete(conv) {
      ensureDeleteModal();
      deleteModal.querySelector('#delete-title').textContent = 'Eliminar la conversación "' + (conv.title || 'sin título') + '"';
      deleteModal.querySelector('#delete-info').textContent = 'Se borra la conversación con todos sus mensajes (preguntas y respuestas del visitante). Esta acción no se puede deshacer.';
      const prev = deleteModal.querySelector('#delete-accept');
      const accept = prev.cloneNode(true); // limpia listeners de una fuente anterior
      prev.replaceWith(accept);
      accept.textContent = 'Eliminar';
      accept.disabled = false;
      accept.addEventListener('click', () => confirmDeleteVisitorConversation(conv));
      deleteModal.classList.remove('hidden');
      deleteModal.classList.add('flex');
    }

    async function confirmDeleteVisitorConversation(conv) {
      const accept = deleteModal.querySelector('#delete-accept');
      accept.disabled = true;
      accept.textContent = 'Eliminando…';
      try {
        const r = await fetch(window.API('/rag/visitor-conversations'), {
          method: 'DELETE', headers: authHeaders(), credentials: 'include',
          body: JSON.stringify({ id: conv.id, heart: 'atscv' })
        });
        const d = await r.json();
        hideDeleteModal();
        if (d.success) {
          visitorConvOffset = 0; // recarga la lista desde la página 1 sin la conversación borrada
          loadVisitorConversations();
        } else {
          showVisitorConvError(d.error || 'No pudimos eliminar la conversación.');
        }
      } catch (_) {
        hideDeleteModal();
        showVisitorConvError('No pudimos eliminar la conversación.');
      }
    }

    // Visitor guard (feature: visitor-guard): Bloquear/Desbloquear al
    // visitante de esta conversación. Es una pausa reversible, no un
    // castigo: al desbloquear el visitante parte de nuevo con el contador
    // en cero. Tras el cambio se recarga la lista para reflejar el badge.
    async function toggleVisitorGuard(conv, btn) {
      const next = conv.blocked !== true; // estado actual → opuesto
      btn.disabled = true;
      try {
        const r = await fetch(window.API('/rag/visitor-guard'), {
          method: 'POST', headers: authHeaders(), credentials: 'include',
          body: JSON.stringify({ visitor_key: conv.visitor_key, blocked: next, heart: 'atscv' })
        });
        const d = await r.json();
        if (!d.success) throw new Error(d.error || 'No pudimos actualizar el bloqueo.');
        visitorConvOffset = 0; // recarga la página 1 con el badge actualizado
        loadVisitorConversations();
      } catch (e) {
        btn.disabled = false;
        showVisitorConvError('No pudimos ' + (next ? 'pausar' : 'reactivar') + ' el chat de este visitante. Inténtalo de nuevo.');
      }
    }

    // Wrap in a function: an addEventListener with the bare function would
    // pass the click Event as `append` (truthy) — and "Actualizar" must
    // always reload page 1.
    $('visitor-conv-refresh').addEventListener('click', function () {
      visitorConvOffset = 0;
      loadVisitorConversations();
    });

    // "Cargar más": hide the button while fetching so a double click cannot
    // request the same page twice; loadVisitorConversations shows it again
    // if the response still has more rows.
    $('visitor-conv-more').addEventListener('click', function () {
      $('visitor-conv-more-wrap').classList.add('hidden');
      visitorConvOffset += VISITOR_CONV_PAGE;
      loadVisitorConversations(true);
    });

    // ---- Editor Quill + reprocesado ----
    let editModal = null;
    let editQuill = null;
    let editSourceId = null;

    async function ensureEditModal() {
      if (editModal) return;
      editModal = document.createElement('div');
      editModal.className = 'hidden fixed inset-0 z-50 items-center justify-center bg-slate-900/60 p-4';
      editModal.innerHTML = '<div class="flex h-[80vh] w-full max-w-3xl flex-col rounded-2xl bg-white shadow-2xl">'
        + '<div class="flex items-center justify-between border-b border-slate-200 px-4 py-3">'
        + '<p id="edit-title" class="text-sm font-semibold text-slate-800"></p>'
        + '<button id="edit-cancel" class="rounded-lg px-2 py-1 text-slate-500 hover:bg-slate-100">×</button>'
        + '</div>'
        + '<div id="edit-quill-host" class="flex-1 overflow-y-auto px-4 py-3"></div>'
        + '<div class="flex items-center justify-end gap-2 border-t border-slate-200 px-4 py-3">'
        + '<button id="edit-save" class="rounded-xl bg-brand-600 px-4 py-2 text-sm font-semibold text-white transition hover:bg-brand-700">Guardar y reprocesar</button>'
        + '</div></div>';
      document.body.appendChild(editModal);
      editModal.querySelector('#edit-cancel').addEventListener('click', () => hideEditModal());
      editModal.querySelector('#edit-save').addEventListener('click', () => saveEdit());
    }

    async function openEditModal(item) {
      await ensureEditModal();
      editSourceId = item.source_id;
      editModal.querySelector('#edit-title').textContent = 'Editar: ' + (item.title || item.source_id);
      let text = captureMeta[item.source_id] && captureMeta[item.source_id].md;
      if (!text) { text = await fetchSourceText(item.source_id); }
      const Quill = await import('../quill-loader.js').then((m) => m.loadQuillEditor());
      const host = editModal.querySelector('#edit-quill-host');
      host.innerHTML = '<div class="rounded-xl border border-slate-300" style="min-height:52vh"></div>';
      editQuill = new Quill(host.firstElementChild, { theme: 'snow', placeholder: 'Contenido del sitio…' });
      editQuill.setText(text);
      editModal.classList.remove('hidden');
      editModal.classList.add('flex');
    }

    function hideEditModal() {
      editModal.classList.add('hidden');
      editModal.classList.remove('flex');
      editSourceId = null;
      editQuill = null;
    }

    async function saveEdit() {
      if (!editSourceId || !editQuill) return;
      const text = editQuill.getText().trim();
      if (text === '') { showError('El contenido no puede quedar vacío.'); return; }
      const saveBtn = editModal.querySelector('#edit-save');
      saveBtn.disabled = true;
      saveBtn.textContent = 'Reprocesando…';
      showCaptureBox('Reprocesando el contenido editado (re-embeddings)…');
      try {
        const r = await fetch(window.API('/rag/sources/text'), {
          method: 'PUT',
          headers: authHeaders(),
          credentials: 'include',
          body: JSON.stringify({ sourceId: editSourceId, text, heart: 'atscv' })
        });
        const d = await r.json();
        if (d.success) {
          if (captureMeta[editSourceId]) captureMeta[editSourceId].md = text;
          saveCaptureMeta();
          hideEditModal();
          showCaptureBox('Contenido reprocesado: ' + d.data.chunks + ' fragmentos actualizados en el RAG.');
          setTimeout(hideCaptureBox, 5000);
          renderSourceList();
        } else {
          showError(d.error || 'No pudimos reprocesar el contenido.');
        }
      } catch (e) {
        showError('Error al reprocesar: ' + e.message);
      } finally {
        saveBtn.disabled = false;
        saveBtn.textContent = 'Guardar y reprocesar';
        hideCaptureBox();
      }
    }

    function renderSourceItem(item) {
      const li = document.createElement('li');
      li.className = 'group';

      const bubble = document.createElement('div');
      bubble.className = 'w-full cursor-pointer rounded-2xl rounded-bl-sm border border-slate-200 bg-slate-50 px-3.5 py-2.5 text-sm text-slate-800 transition hover:border-brand-300';

      const header = document.createElement('div');
      header.className = 'flex items-center gap-2';
      const icon = document.createElement('span');
      icon.className = 'flex h-7 w-7 flex-none items-center justify-center rounded-full ' + (item.kind === 'site' ? 'bg-brand-100 text-brand-700' : (item.kind === 'informe' ? 'bg-amber-100 text-amber-700' : 'bg-slate-200 text-slate-600'));
      icon.innerHTML = item.kind === 'site'
        ? '<svg viewBox="0 0 24 24" class="h-4 w-4" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3a14 14 0 0 1 0 18 14 14 0 0 1 0-18z"/></svg>'
        : '<svg viewBox="0 0 24 24" class="h-4 w-4" fill="none" stroke="currentColor" stroke-width="2"><path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5"/></svg>';
      const title = document.createElement('p');
      title.className = 'min-w-0 flex-1 truncate text-sm font-medium text-slate-800';
      title.textContent = item.title || item.source_id;
      const chatOn = item.chat_enabled !== false;
      const chatBtn = document.createElement('button');
      chatBtn.className = 'flex-none rounded-lg px-2.5 py-1 text-[11px] font-semibold transition border ' + (chatOn
        ? 'bg-emerald-50 border-emerald-300 text-emerald-700 hover:bg-emerald-100'
        : 'bg-slate-100 border-slate-300 text-slate-500 hover:bg-slate-200');
      chatBtn.textContent = chatOn ? 'En el chat: SÍ' : 'En el chat: NO';
      chatBtn.title = 'Un click alterna si este contenido se usa en el chat';
      chatBtn.addEventListener('click', async (e) => {
        e.stopPropagation();
        chatBtn.disabled = true;
        try {
          const r = await fetch(window.API('/rag/sources/chat-enabled'), {
            method: 'POST', headers: authHeaders(), credentials: 'include',
            body: JSON.stringify({ source_id: item.source_id, enabled: !chatOn, heart: 'atscv' })
          });
          const d = await r.json();
          if (d.success) { item.chat_enabled = !chatOn; renderSourceList(); }
          else showError(d.error || 'No pudimos cambiar la autorización.');
        } catch (_) { showError('No pudimos cambiar la autorización.'); }
      });

      const meta = document.createElement('p');
      meta.className = 'flex-none text-[11px] text-slate-400';
      meta.textContent = new Date(item.created_at.replace(' ', 'T') + 'Z').toLocaleString('es-CL');

      // Acciones (mismos iconos que la barra de análisis)
      const actions = document.createElement('div');
      actions.className = 'flex flex-none items-center gap-1';

      const dlBtn = actionIcon('download', 'Descargar contenido en PDF');
      dlBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        downloadSourcePdf(item);
      });

      const codeBtn = actionIcon('code', 'Instrucciones de integración del chat');
      codeBtn.addEventListener('click', async (e) => {
        e.stopPropagation();
        detail.replaceChildren(buildInstructive(item, detail));
        detail.classList.toggle('hidden');
      });

      const editBtn = actionIcon('pencil', 'Modificar y reprocesar');
      editBtn.addEventListener('click', async (e) => {
        e.stopPropagation();
        try { await openEditModal(item); } catch (err) { showError('No pudimos abrir el editor: ' + err.message); }
      });

      const delBtn = actionIcon('trash', 'Eliminar del RAG', 'rounded p-1 text-slate-500 transition hover:bg-slate-200 hover:text-rose-600');
      delBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        openDeleteConfirm(item);
      });

      actions.append(dlBtn, codeBtn, editBtn, delBtn);
      header.append(icon, title, chatBtn, meta, actions);
      bubble.append(header);

      const detail = document.createElement('div');
      detail.className = 'hidden mt-3';
      bubble.addEventListener('click', async () => {
        const open = detail.classList.contains('hidden');
        detail.classList.toggle('hidden');
        if (open && detail.children.length === 0) {
          detail.innerHTML = '<p class="text-xs text-slate-400">Cargando contenido…</p>';
          try {
            let md = (captureMeta[item.source_id] || {}).md;
            if (!md) md = await fetchSourceText(item.source_id);
            const box = document.createElement('div');
            box.className = 'max-h-[420px] overflow-y-auto rounded-lg border border-slate-200 bg-white p-3 text-[12.5px] leading-relaxed text-slate-700';
            box.innerHTML = renderMiniMd(md);
            detail.replaceChildren(box);
          } catch (err) {
            detail.innerHTML = '<p class="text-xs text-rose-600">No pudimos cargar el contenido: ' + escMd(err.message) + '</p>';
          }
        }
      });

      li.append(bubble, detail);
      return li;
    }

    // Chat-attach refresh: the chat widget dispatches chat:documents-ingested
    // after saving attachments, so the "Mis documentos" list reflects them
    // WITHOUT a page reload. Idempotent render; listener is parse-once.
    document.addEventListener('chat:documents-ingested', () => {
      renderSourceList();
    });

    // Guard de concurrencia: el panel pide la lista al arrancar y otra vez
    // con cada adjunto. Si la primera respuesta llega DESPUÉS de la segunda,
    // el render viejo borraría los documentos nuevos (replaceChildren con 0
    // elementos). Solo pinta la respuesta más reciente.
    let renderSourceListSeq = 0;

    async function renderSourceList() {
      const list = $('capture-list');
      // La lista de adjuntos pertenece al producto anterior. Si ya no está
      // en el DOM, no hay nada que pintar y tampoco corresponde pedir fuentes.
      if (!list) return;
      const seq = ++renderSourceListSeq;
      try {
        const r = await fetch(window.API('/rag/sources?heart=') + encodeURIComponent('atscv'), { headers: authHeaders(), credentials: 'include' });
        if (!r.ok) throw new Error('HTTP ' + r.status);
        const d = await r.json();
        if (seq !== renderSourceListSeq) return; // hay una respuesta más nueva
        const items = d && d.data && Array.isArray(d.data.sources) ? d.data.sources : [];
        renderGlobalEmbedBox((d && d.data && d.data.heart) || 'atscv');
        const empty = $('captures-empty');
        if (empty) empty.classList.toggle('hidden', items.length > 0);
        list.replaceChildren();
        for (const it of items) {
          const meta = captureMeta[it.source_id] || {};
          list.append(renderSourceItem(Object.assign({}, it, {
            snippet_heart: meta.snippet_heart || d.data.heart,
            snippet_owner: meta.snippet_owner || ((state.user || {}).user || {}).id || '',
            host: it.kind === 'site' ? (it.title || '') : ''
          })));
        }
      } catch (e) {
        // Surfacar el fallo: una lista silenciosamente vacía es imposible de depurar.
        console.error('[panel] list-sources falló:', e);
        renderGlobalEmbedBox('atscv');
        const box = $('captures-empty');
        if (box) {
          box.classList.remove('hidden');
          // OJO: replaceChildren() SIN argumentos vaciaría el mensaje que
          // acabamos de escribir (por eso el fallo se veía como «lista vacía»).
          box.replaceChildren();
          const titulo = document.createElement('p');
          titulo.className = 'text-rose-600 font-medium';
          titulo.textContent = 'No pudimos cargar tu lista de fuentes.';
          const detalle = document.createElement('p');
          detalle.className = 'mt-1 text-xs text-slate-500';
          detalle.textContent = 'Detalle: ' + String(e && e.message || e)
            + '. Recarga la página (Ctrl+Shift+R); si persiste, es un problema de sesión o de red.';
          box.replaceChildren(titulo, detalle);
        }
        list.replaceChildren();
      }
    }

    // ---- Asistente vía WhatsApp (AsistenteWsp): switch + sesión del
    // cliente + QR de asociación + instructivo del ícono para el sitio.
    // Todo self-service: la sesión se crea/arranca desde acá y el QR vive
    // en un modal que consulta el estado hasta quedar "ready".
    async function fetchWspChatConfig(heart) {
      const res = await fetch(window.API('/wsp/chat-config?heart=' + encodeURIComponent(heart || 'atscv')), { credentials: 'include' });
      const d = await res.json().catch(() => null);
      if (!res.ok || !d || !d.success) {
        throw new Error((d && d.error) || 'No pudimos leer la configuración de WhatsApp.');
      }
      return d.data;
    }

    function showWspQrModal(heart, onLinked) {
      const overlay = document.createElement('div');
      overlay.className = 'fixed inset-0 z-[100] flex items-center justify-center bg-slate-900/70 p-4';
      overlay.setAttribute('role', 'dialog');
      overlay.setAttribute('aria-modal', 'true');
      overlay.setAttribute('aria-label', 'Asociar mi WhatsApp con el Asistente');

      const card = document.createElement('div');
      card.className = 'w-full max-w-sm rounded-2xl bg-white p-6 text-center shadow-2xl';

      const title = document.createElement('h3');
      title.className = 'text-base font-semibold text-slate-900';
      title.textContent = 'Asocia tu WhatsApp con el Asistente';

      const copy = document.createElement('p');
      copy.className = 'mt-2 text-sm leading-relaxed text-slate-600';
      copy.textContent = 'Escanea este código desde tu teléfono (WhatsApp → Dispositivos vinculados → Asociar un dispositivo). Tu número queda asociado al Asistente: el bot responderá a tus visitantes con la información de tu sitio.';

      const behavior = document.createElement('p');
      behavior.className = 'mt-2 text-xs leading-relaxed text-slate-500';
      behavior.textContent = 'Cuando respondas personalmente a alguien, el bot se detiene en esa conversación y vuelve solo después de un rato sin mensajes tuyos. Tú siempre tienes la última palabra.';

      const qrHost = document.createElement('div');
      qrHost.className = 'mt-4 flex min-h-[220px] items-center justify-center';

      const statusLine = document.createElement('p');
      statusLine.className = 'mt-3 text-xs text-slate-500';
      statusLine.textContent = 'Esperando el código…';

      const closeBtn = document.createElement('button');
      closeBtn.type = 'button';
      closeBtn.className = 'mt-4 rounded-lg border border-slate-300 bg-white px-4 py-1.5 text-xs font-medium text-slate-600 transition hover:border-slate-400';
      closeBtn.textContent = 'Cerrar';

      card.append(title, copy, behavior, qrHost, statusLine, closeBtn);
      overlay.append(card);
      document.body.append(overlay);

      let closed = false;
      const stop = () => { closed = true; overlay.remove(); };
      closeBtn.addEventListener('click', stop);
      overlay.addEventListener('click', (ev) => { if (ev.target === overlay) stop(); });

      // WhatsApp-style self-refresh: the gateway regenerates the QR about
      // every 20 seconds. When a new one arrives (different string) the
      // countdown restarts; if the window passes without a change we draw
      // a manual refresh — a stale QR is exactly what makes WhatsApp
      // answer "no se puede vincular a dispositivo".
      const REFRESH_SECONDS = 20;
      const POLL_MS = 3000;
      let lastQr = '';
      let countdown = REFRESH_SECONDS;

      const qrWrap = document.createElement('div');
      qrWrap.className = 'mx-auto w-full max-w-[240px]';
      qrWrap.hidden = true;
      const qrImg = document.createElement('img');
      qrImg.alt = 'Código QR para asociar tu WhatsApp';
      qrImg.className = 'w-full rounded-xl border border-slate-200';
      const bar = document.createElement('div');
      bar.className = 'mt-2 h-1 w-full overflow-hidden rounded-full bg-slate-200';
      bar.setAttribute('aria-hidden', 'true');
      const barFill = document.createElement('div');
      barFill.className = 'h-full w-full bg-emerald-500 transition-all duration-700 ease-linear';
      bar.append(barFill);
      const refreshBtn = document.createElement('button');
      refreshBtn.type = 'button';
      refreshBtn.hidden = true;
      refreshBtn.className = 'mt-2 w-full rounded-lg bg-slate-800 px-3 py-1.5 text-xs font-medium text-white transition hover:bg-slate-700';
      refreshBtn.textContent = 'Actualizar el código';
      refreshBtn.addEventListener('click', () => {
        countdown = REFRESH_SECONDS;
        refreshBtn.hidden = true;
        poll();
      });
      qrWrap.append(qrImg, bar, refreshBtn);
      qrHost.replaceChildren(qrWrap);

      const poll = async () => {
        if (closed) return;
        try {
          const data = await fetchWspChatConfig(heart);
          if (data.session_linked) {
            qrHost.replaceChildren();
            statusLine.textContent = '¡Listo! Tu WhatsApp quedó asociado al Asistente.';
            closeBtn.textContent = 'Perfecto';
            if (!closed && onLinked) setTimeout(() => { if (!closed) { stop(); onLinked(); } }, 1200);
            return;
          }
          if (data.qr) {
            qrWrap.hidden = false;
            if (data.qr !== lastQr) {
              lastQr = data.qr;
              qrImg.src = data.qr;
              countdown = REFRESH_SECONDS;
              refreshBtn.hidden = true;
              barFill.style.width = '100%';
            }
            statusLine.textContent = 'Escanea con tu WhatsApp y espera: se asocia solo.';
          } else {
            statusLine.textContent = 'Preparando el código QR… (unos segundos)';
          }
        } catch (_) { /* reintenta en el siguiente ciclo */ }

        countdown -= POLL_MS / 1000;
        if (countdown <= 0 && lastQr !== '') {
          // The window passed without WhatsApp sending a newer QR: offer the
          // manual refresh instead of letting people scan a retired code.
          barFill.style.width = '0%';
          refreshBtn.hidden = false;
          statusLine.textContent = 'Si el código falló, genere uno nuevo: toca «Actualizar el código» y escanee al instante.';
        } else if (lastQr !== '') {
          barFill.style.width = Math.max(0, (countdown / REFRESH_SECONDS) * 100) + '%';
        }
        setTimeout(poll, POLL_MS);
      };
      poll();
    }

    async function renderWspAssistantSection(container, heart, owner) {
      if (!container) return;
      container.replaceChildren();
      if (!owner) return;

      let data;
      try {
        data = await fetchWspChatConfig(heart);
      } catch (e) {
        const err = document.createElement('p');
        err.className = 'text-xs text-slate-400';
        err.textContent = 'El asistente por WhatsApp no está disponible ahora. Refresca la vista para reintentar.';
        container.append(err);
        return;
      }

      const card = document.createElement('div');
      card.className = 'rounded-xl border border-emerald-200 bg-emerald-50 p-4 space-y-3 text-left';

      const head = document.createElement('div');
      head.className = 'flex items-start justify-between gap-3';

      const headText = document.createElement('div');
      headText.className = 'flex flex-col gap-1';
      const headTitle = document.createElement('p');
      headTitle.className = 'text-sm font-semibold text-emerald-900';
      headTitle.textContent = 'Asistente vía WhatsApp';
      const headHint = document.createElement('p');
      headHint.className = 'text-xs leading-relaxed text-emerald-800';
      headHint.textContent = data.enabled
        ? 'Tus visitantes también pueden preguntar por WhatsApp: responde el bot con la misma información, y el cobro va a tu saldo igual que el chat web.'
        : 'Actívalo para que tus visitantes también pregunten por WhatsApp. Puedes tener los dos métodos a la vez.';
      headText.append(headTitle, headHint);

      const label = document.createElement('label');
      label.className = 'relative mt-0.5 inline-flex shrink-0 cursor-pointer items-center';
      if (!data.phone_registered) label.classList.add('opacity-50', 'cursor-not-allowed');
      const toggle = document.createElement('input');
      toggle.type = 'checkbox';
      toggle.role = 'switch';
      toggle.id = 'wsp-assistant-toggle';
      toggle.checked = !!data.enabled;
      toggle.disabled = !data.phone_registered;
      toggle.className = 'peer sr-only';
      const track = document.createElement('span');
      track.setAttribute('aria-hidden', 'true');
      track.className = 'block h-6 w-11 rounded-full bg-slate-300 transition peer-checked:bg-emerald-600 peer-focus-visible:ring-2 peer-focus-visible:ring-emerald-400 peer-focus-visible:ring-offset-2';
      const knob = document.createElement('span');
      knob.setAttribute('aria-hidden', 'true');
      knob.className = 'absolute left-0.5 top-0.5 block h-5 w-5 bg-white shadow-sm transition-transform peer-checked:translate-x-5';
      label.append(toggle, track, knob);

      head.append(headText, label);
      card.append(head);

      if (!data.phone_registered) {
        const need = document.createElement('p');
        need.className = 'text-xs leading-relaxed text-amber-700';
        need.textContent = 'Para activarlo necesitamos tu teléfono: agrégalo en tu Perfil (arriba, el campo "Teléfono"). Lo usamos solo para esto y lo puedes borrar cuando quieras.';
        card.append(need);
      }

      if (data.enabled) {
        const state = document.createElement('p');
        if (data.session_linked) {
          state.className = 'text-xs font-medium text-emerald-800';
          state.textContent = 'Tu WhatsApp está asociado ✓ (' + (data.assistant_number || 'tu número') + '). El bot responde a tus visitantes; cuando respondas personalmente, el bot se detiene en esa conversación.';
        } else {
          state.className = 'text-xs font-medium text-amber-700';
          state.textContent = 'Falta asociar tu número: escanea el código QR con tu WhatsApp.';

          const linkBtn = document.createElement('button');
          linkBtn.type = 'button';
          linkBtn.className = 'rounded-lg bg-emerald-600 px-3 py-1.5 text-xs font-semibold text-white transition hover:bg-emerald-700';
          linkBtn.textContent = 'Asociar mi WhatsApp';
          linkBtn.addEventListener('click', () => showWspQrModal(heart, () => renderWspAssistantSection(container, heart, owner)));
          card.append(linkBtn);
        }
        card.append(state);

        if (data.session_linked) {
          const steps = document.createElement('div');
          steps.className = 'space-y-2';
          steps.append(buildStepRows([
            ['#059669', '1', (data.steps && data.steps[0]) || 'Copia el código del ícono.'],
            ['#2563eb', '2', (data.steps && data.steps[1]) || 'Pégalo antes de </body> en tu página.'],
            ['#d97706', '3', (data.steps && data.steps[2]) || 'Guarda y recarga: el ícono verde abre WhatsApp con tu asistente.'],
          ]));
          card.append(steps);

          if (data.snippet) {
            const pre = document.createElement('pre');
            pre.className = 'mt-2 overflow-x-auto rounded-lg bg-slate-900 p-3 text-[11px] leading-relaxed text-emerald-200';
            pre.textContent = data.snippet;

            const copyBtn = document.createElement('button');
            copyBtn.type = 'button';
            copyBtn.className = 'mt-2 rounded-lg bg-emerald-600 px-3 py-1.5 text-xs font-semibold text-white transition hover:bg-emerald-700';
            copyBtn.textContent = 'Copiar código del ícono WSP';
            copyBtn.addEventListener('click', () => {
              navigator.clipboard.writeText(data.snippet).then(() => {
                copyBtn.textContent = '¡Copiado!';
                setTimeout(() => { copyBtn.textContent = 'Copiar código del ícono WSP'; }, 2000);
              }).catch(() => { copyBtn.textContent = 'Copia manual'; });
            });

            card.append(pre, copyBtn);
            card.append(buildWspDemoButton(data.wa_link || 'https://wa.me/' + (data.assistant_number || '').replace(/\D/g, '')));
          }
        }
      }

      toggle.addEventListener('change', async () => {
        const next = toggle.checked;
        toggle.disabled = true;
        try {
          const res = await fetch(window.API('/wsp/chat-config?heart=' + encodeURIComponent(heart || 'atscv')), {
            method: 'PUT',
            credentials: 'include',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ enabled: next, heart: heart || 'atscv' }),
          });
          const d = await res.json().catch(() => null);
          if (!res.ok || !d || !d.success) {
            throw new Error((d && d.error) || 'No pudimos guardar tu preferencia ahora.');
          }
          if (next && d.data && !d.data.session_linked) {
            renderWspAssistantSection(container, heart, owner);
            showWspQrModal(heart, () => renderWspAssistantSection(container, heart, owner));
            return;
          }
          renderWspAssistantSection(container, heart, owner);
        } catch (e) {
          toggle.checked = !next;
          toggle.disabled = false;
          const errLine = document.createElement('p');
          errLine.className = 'text-xs text-amber-700';
          errLine.textContent = e.message;
          card.append(errLine);
        }
      });

      container.append(card);
    }

    // ---- Código de inserción global (feature: embed-rag-config) ----
    // Caja fija y plegable encima de la lista de fuentes, con el instructivo
    // completo de 3 pasos y la misma caja de voz compartida (config
    // owner+heart). El snippet GLOBAL lleva solo owner+heart (sin
    // data-source-id): el widget responde sobre la selección por defecto =
    // todas las fuentes con chat activado de ese owner+heart. Cada tarjeta
    // de abajo tiene su propio código limitado a esa fuente. Estado abierto
    // recordado en localStorage (opcional).
    const GLOBAL_EMBED_OPEN_KEY = 'ld_global_embed_open';

    function renderGlobalEmbedBox(heart) {
      const box = $('global-embed-box');
      if (!box) return;
      const owner = ((state.user || {}).user || {}).id || '';
      if (!owner) {
        box.classList.add('hidden');
        box.replaceChildren();
        return; // solo con sesión iniciada
      }

      const origin = window.location.origin;
      const snippet = '<script src="' + origin + '/embed/corporate-chat.js?v=' + CORPORATE_CHAT_JS_V + '"\n'
        + '        data-api-base="' + origin + '"\n'
        + '        data-heart="' + (heart || 'atscv') + '"\n'
        + '        data-owner-id="' + owner + '"\n'
        + '        data-title="Asistente mi sitio"><' + '/script>';

      const title = document.createElement('h3');
      title.className = 'text-sm font-semibold text-slate-800';
      title.textContent = 'Código de inserción global';

      const details = document.createElement('details');
      try {
        details.open = localStorage.getItem(GLOBAL_EMBED_OPEN_KEY) === '1';
      } catch (_) { /* storage bloqueado: arranca cerrado */ }
      details.addEventListener('toggle', () => {
        try { localStorage.setItem(GLOBAL_EMBED_OPEN_KEY, details.open ? '1' : '0'); } catch (_) { /* no crítico */ }
      });

      const summary = document.createElement('summary');
      summary.className = 'cursor-pointer select-none text-xs font-medium text-brand-700 hover:text-brand-800';
      summary.textContent = 'Ver el código para pegar en tu sitio';

      // Instructivo completo (mismos 3 pasos que el código por tarjeta),
      // con el paso 3 adaptado: este código responde sobre la selección por
      // defecto (las fuentes con chat activado en esta lista) y cada tarjeta
      // de abajo lleva su propio código limitado a esa fuente.
      const stepsBox = document.createElement('div');
      stepsBox.className = 'mt-2 space-y-2';
      stepsBox.append(buildStepRows([
        ['#2563eb', '1', 'Copia este código global (es la llave de tu asistente):'],
        ['#059669', '2', 'Pégalo en tu página, justo antes de </body>. Funciona en cualquier web.'],
        ['#d97706', '3', 'Guarda y recarga tu sitio: verás la burbuja abajo a la izquierda. Este código responde sobre las fuentes de conocimiento que tienes activadas por defecto (las que tienen el chat activado en esta lista); cada tarjeta de abajo tiene su propio código, limitado a esa fuente.'],
      ]));

      const voiceSlot = document.createElement('div');
      voiceSlot.className = 'mt-2';
      voiceSlot.append(buildVoiceControl(null));

      // Apariencia del bot: misma config owner+heart que la voz; compartida
      // con el instructivo por tarjeta.
      const appearanceSlot = document.createElement('div');
      appearanceSlot.className = 'mt-2';
      appearanceSlot.append(buildAppearanceControl(null));

      // Asistente vía WhatsApp (AsistenteWsp): switch + instructivo de
      // integración del ícono WSP. Se puebla async con la config real
      // (GET/PUT /wsp/chat-config).
      const wspSlot = document.createElement('div');
      wspSlot.className = 'mt-2';
      renderWspAssistantSection(wspSlot, heart || 'atscv', owner);

      const pre = document.createElement('pre');
      pre.className = 'mt-2 overflow-x-auto rounded-lg bg-slate-900 p-3 text-[11px] leading-relaxed text-emerald-200';
      pre.textContent = snippet;

      const copyBtn = document.createElement('button');
      copyBtn.className = 'mt-2 rounded-lg bg-brand-600 px-3 py-1.5 text-xs font-semibold text-white transition hover:bg-brand-700';
      copyBtn.textContent = 'Copiar código';
      copyBtn.addEventListener('click', () => {
        navigator.clipboard.writeText(snippet).then(() => {
          copyBtn.textContent = '¡Copiado!';
          setTimeout(() => { copyBtn.textContent = 'Copiar código'; }, 2000);
        }).catch(() => { copyBtn.textContent = 'Copia manual'; });
      });

      details.append(
        summary,
        stepsBox,
        voiceSlot,
        appearanceSlot,
        wspSlot,
        pre,
        copyBtn,
        buildChatDemoButton({
          apiBase: origin,
          heart: heart || 'atscv',
          ownerId: owner,
          title: 'Asistente mi sitio',
          sourceId: '',
        }),
      );
      box.replaceChildren(title, details);
      box.classList.remove('hidden');
    }

    function addCapturedSite(item) {
      if (item.source_id) {        captureMeta[item.source_id] = Object.assign(captureMeta[item.source_id] || {}, {
          md: item.markdown || '', snippet_heart: item.snippet_heart || '', snippet_owner: item.snippet_owner || ''
        });
        saveCaptureMeta();
      }
      renderSourceList();
    }

  