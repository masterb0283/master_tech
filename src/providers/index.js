import config from '../config.js';
import mock from './mock.js';
import template from './template.js';
import clubkonnect from './clubkonnect.js';

const providers = { mock, template, clubkonnect };

const provider = providers[config.provider];
if (!provider) throw new Error(`Unknown VTU_PROVIDER "${config.provider}". Available: ${Object.keys(providers).join(', ')}`);

export default provider;
