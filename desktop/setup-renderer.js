const desktop = window.__HEALTHLEDGER_DESKTOP__;
const setupApi = desktop?.setupApi;

const tabAuto = document.getElementById('tab-auto');
const tabManual = document.getElementById('tab-manual');
const panelAuto = document.getElementById('panel-auto');
const panelManual = document.getElementById('panel-manual');

const sbPatInput = document.getElementById('supabase-pat');
const btnLoadSb = document.getElementById('btn-load-sb');
const sbProjectsSection = document.getElementById('sb-projects-section');
const sbProjectSelect = document.getElementById('sb-project-select');
const sbOrgSelect = document.getElementById('sb-org-select');
const sbNewName = document.getElementById('sb-new-name');
const sbNewRegion = document.getElementById('sb-new-region');
const sbNewPass = document.getElementById('sb-new-pass');
const btnProvisionSb = document.getElementById('btn-provision-sb');
const btnCreateSb = document.getElementById('btn-create-sb');

const sbUrlInput = document.getElementById('supabase-url');
const sbPubInput = document.getElementById('supabase-publishable');
const sbSvcInput = document.getElementById('supabase-service');
const sbStatus = document.getElementById('sb-status');

const vcTokenInput = document.getElementById('vercel-token');
const vcProjectInput = document.getElementById('vercel-project');
const btnSyncVc = document.getElementById('btn-sync-vc');
const vcStatus = document.getElementById('vc-status');
const ghTokenInput = document.getElementById('github-token');
const btnSaveLaunch = document.getElementById('btn-save-launch');
const versionPill = document.getElementById('app-version');

function setStatus(el, message, kind = 'info') {
  el.textContent = message;
  el.className = `status ${kind}`;
}

function switchTab(mode) {
  const auto = mode === 'auto';
  tabAuto.classList.toggle('active', auto);
  tabManual.classList.toggle('active', !auto);
  panelAuto.classList.toggle('hidden', !auto);
  panelManual.classList.toggle('hidden', auto);
}

tabAuto.addEventListener('click', () => switchTab('auto'));
tabManual.addEventListener('click', () => switchTab('manual'));

document.getElementById('open-sb-tokens').addEventListener('click', () => {
  setupApi?.openExternal('https://supabase.com/dashboard/account/tokens');
});

document.getElementById('open-vc-tokens').addEventListener('click', () => {
  setupApi?.openExternal('https://vercel.com/account/tokens');
});

async function init() {
  if (!setupApi) return;
  const state = await setupApi.getInitialState();
  if (state?.appVersion) {
    versionPill.textContent = `v${state.appVersion}`;
  }
  if (state?.supabaseUrl) sbUrlInput.value = state.supabaseUrl;
  if (state?.supabasePublishableKey) sbPubInput.value = state.supabasePublishableKey;
  if (state?.serviceRoleKey) sbSvcInput.value = state.serviceRoleKey;
  if (state?.vercelProjectName) vcProjectInput.value = state.vercelProjectName;
  if (state?.hasGithubUpdateToken) {
    ghTokenInput.placeholder = 'Saved encrypted token on file (leave blank to keep)';
  }
  if (state?.supabaseUrl && state?.supabasePublishableKey) {
    switchTab('manual');
    setStatus(sbStatus, 'Saved Supabase configuration loaded. You can edit or launch directly.', 'ok');
  }
}

btnLoadSb.addEventListener('click', async () => {
  const pat = sbPatInput.value.trim();
  if (!pat) {
    setStatus(sbStatus, 'Paste a Supabase Personal Access Token first.', 'err');
    return;
  }

  btnLoadSb.disabled = true;
  setStatus(sbStatus, 'Loading Supabase organizations and projects...', 'info');
  try {
    const [orgs, projects] = await Promise.all([
      setupApi.listSupabaseOrgs(pat),
      setupApi.listSupabaseProjects(pat),
    ]);

    sbOrgSelect.innerHTML = '';
    for (const org of orgs || []) {
      const opt = document.createElement('option');
      opt.value = org.id;
      opt.textContent = `${org.name} (${org.id})`;
      sbOrgSelect.appendChild(opt);
    }

    sbProjectSelect.innerHTML = '';
    for (const proj of projects || []) {
      const opt = document.createElement('option');
      opt.value = proj.id;
      opt.textContent = `${proj.name} (${proj.id} — ${proj.region})`;
      sbProjectSelect.appendChild(opt);
    }

    sbProjectsSection.classList.remove('hidden');
    setStatus(
      sbStatus,
      `Loaded ${projects?.length ?? 0} Supabase project(s). Select one and click Provision Schema & Fetch Keys.`,
      'ok',
    );
  } catch (err) {
    setStatus(sbStatus, `Supabase API error: ${err.message || err}`, 'err');
  } finally {
    btnLoadSb.disabled = false;
  }
});

async function runProvision(projectRef, pat) {
  setStatus(sbStatus, `Applying SQL migrations and retrieving keys for ${projectRef}...`, 'info');
  const keys = await setupApi.provisionSupabaseSchema({ pat, projectRef });
  sbUrlInput.value = keys.url || '';
  sbPubInput.value = keys.publishableKey || '';
  sbSvcInput.value = keys.serviceRoleKey || '';
  switchTab('manual');
  setStatus(
    sbStatus,
    `Supabase project ${projectRef} provisioned and keys populated. Click "Save & Launch HealthLedger Vault" below.`,
    'ok',
  );
}

btnProvisionSb.addEventListener('click', async () => {
  const pat = sbPatInput.value.trim();
  const projectRef = sbProjectSelect.value;
  if (!pat || !projectRef) {
    setStatus(sbStatus, 'Select a Supabase project first.', 'err');
    return;
  }
  btnProvisionSb.disabled = true;
  try {
    await runProvision(projectRef, pat);
  } catch (err) {
    setStatus(sbStatus, `Provisioning failed: ${err.message || err}`, 'err');
  } finally {
    btnProvisionSb.disabled = false;
  }
});

btnCreateSb.addEventListener('click', async () => {
  const pat = sbPatInput.value.trim();
  const organizationId = sbOrgSelect.value;
  const name = sbNewName.value.trim() || 'HealthLedger';
  const region = sbNewRegion.value;
  const dbPass = sbNewPass.value;

  if (!pat || !organizationId || !dbPass) {
    setStatus(sbStatus, 'Organization, project name, and database password are required.', 'err');
    return;
  }

  btnCreateSb.disabled = true;
  setStatus(sbStatus, 'Creating Supabase project (this may take 30-90 seconds to initialize)...', 'info');
  try {
    const created = await setupApi.createSupabaseProject({
      pat,
      name,
      organizationId,
      region,
      dbPass,
    });
    if (!created?.id) {
      throw new Error('Supabase did not return a project ID.');
    }
    await runProvision(created.id, pat);
  } catch (err) {
    setStatus(sbStatus, `Project creation/provisioning failed: ${err.message || err}`, 'err');
  } finally {
    btnCreateSb.disabled = false;
  }
});

btnSyncVc.addEventListener('click', async () => {
  const token = vcTokenInput.value.trim();
  const projectName = vcProjectInput.value.trim();
  const supabaseUrl = sbUrlInput.value.trim();
  const supabasePublishableKey = sbPubInput.value.trim();
  const serviceRoleKey = sbSvcInput.value.trim();

  if (!token || !projectName) {
    setStatus(vcStatus, 'Enter both a Vercel API token and Vercel project name/ID.', 'err');
    return;
  }
  if (!supabaseUrl || !supabasePublishableKey) {
    setStatus(vcStatus, 'Configure Supabase URL and Publishable Key first.', 'err');
    return;
  }

  btnSyncVc.disabled = true;
  setStatus(vcStatus, `Syncing environment variables to Vercel project "${projectName}"...`, 'info');
  try {
    await setupApi.syncVercelEnv({
      token,
      projectName,
      supabaseUrl,
      supabasePublishableKey,
      serviceRoleKey,
    });
    setStatus(
      vcStatus,
      `Synced environment variables to Vercel project "${projectName}" (production, preview, development).`,
      'ok',
    );
  } catch (err) {
    setStatus(vcStatus, `Vercel sync failed: ${err.message || err}`, 'err');
  } finally {
    btnSyncVc.disabled = false;
  }
});

btnSaveLaunch.addEventListener('click', async () => {
  const supabaseUrl = sbUrlInput.value.trim();
  const supabasePublishableKey = sbPubInput.value.trim();
  const serviceRoleKey = sbSvcInput.value.trim();
  const vercelProjectName = vcProjectInput.value.trim();
  const githubUpdateToken = ghTokenInput.value.trim();

  if (!/^https?:\/\/.+/i.test(supabaseUrl) || !supabasePublishableKey) {
    setStatus(sbStatus, 'A valid Supabase URL and Publishable/Anon Key are required.', 'err');
    switchTab('manual');
    return;
  }

  btnSaveLaunch.disabled = true;
  btnSaveLaunch.textContent = 'Starting HealthLedger Vault...';
  try {
    await setupApi.saveAndLaunch({
      supabaseUrl,
      supabasePublishableKey,
      serviceRoleKey,
      vercelProjectName,
      githubUpdateToken: githubUpdateToken || undefined,
    });
  } catch (err) {
    btnSaveLaunch.disabled = false;
    btnSaveLaunch.textContent = 'Save & Launch HealthLedger Vault';
    setStatus(sbStatus, `Launch failed: ${err.message || err}`, 'err');
  }
});

void init();
