// Bot 3 "ปิดบิล": the group a closing message comes from decides the branch (see utils/lineGroupBinding.js).
const { makeGroupBinding } = require('./lineGroupBinding');

module.exports = makeGroupBinding({ groupKey: 'line_group_id_bot3', bindCodeKey: 'line_bot3_bind_code' });
