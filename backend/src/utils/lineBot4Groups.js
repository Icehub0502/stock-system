// Bot 4 "สั่งของใช้": the group an order comes from decides the branch (see utils/lineGroupBinding.js).
const { makeGroupBinding } = require('./lineGroupBinding');

module.exports = makeGroupBinding({ groupKey: 'line_group_id_bot4', bindCodeKey: 'line_bot4_bind_code' });
