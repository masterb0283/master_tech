import { defineRailway, github, project, service, volume } from "railway/iac";

export default defineRailway(() => {
  const master_techVolumeE7DY = volume("master_tech-volume-e7DY", { alerts: { usage: { "100": {}, "80": {}, "95": {} } }, allowOnlineResize: true, region: "iad", sizeMB: 500 });
  const master_tech = service("master_tech", {
    // Follows the main branch (no pinned commit), so every push can deploy.
    source: github("masterb0283/master_tech", { branch: "main", upstreamUrl: "https://github.com/masterb0283/master_tech" }),
    replicas: { "iad": 1 },
    // A new version only goes live once /api/health answers; a crashed server restarts by itself.
    deploy: {
      startCommand: "npm start",
      healthcheckPath: "/api/health",
      healthcheckTimeout: 120,
      restartPolicyType: "ALWAYS",
    },
    domains: ["mastervtu.com"],
    networking: { privateNetworkEndpoint: "mastertech" },
    volumeMounts: { "/data": master_techVolumeE7DY },
  });

  return project("endearing-presence", {
    variables: { managed: false },
    resources: [master_tech, master_techVolumeE7DY],
  });
});
