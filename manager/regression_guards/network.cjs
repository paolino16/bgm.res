const net=require('node:net'),dns=require('node:dns');
function local(host){if(!host)return true;host=String(host).toLowerCase();return host==='localhost'||net.isIP(host)===4&&host.startsWith('127.')||net.isIP(host)===6&&(host==='::1'||/^::ffff:127\./.test(host));}
function check(host){if(!local(host))throw Error('Offline regression blocked external network; use --online explicitly: '+host);}
const connect=net.Socket.prototype.connect;
net.Socket.prototype.connect=function(...args){let options=args[0];if(Array.isArray(options))options=options[0];const host=options&&typeof options==='object'?(options.path?null:options.host):typeof args[1]==='string'?args[1]:null;check(host);return connect.apply(this,args);};
for(const source of [dns,dns.promises,dns.Resolver.prototype])for(const name of ['lookup','resolve','resolve4','resolve6','resolveAny','resolveCname','resolveMx','resolveNaptr','resolveNs','resolvePtr','resolveSoa','resolveSrv','resolveTxt']){const original=source[name];if(typeof original==='function')source[name]=function(host,...args){check(host);return original.call(this,host,...args);};}
const dgram=require('node:dgram'),send=dgram.Socket.prototype.send;
dgram.Socket.prototype.send=function(...args){check(args.find((v,i)=>i>0&&typeof v==='string'));return send.apply(this,args);};
