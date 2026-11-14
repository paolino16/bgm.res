"""Offline regression children may use loopback services, never the public network."""
import ipaddress
import socket


def local(host):
    if host is None:
        return True
    if isinstance(host, bytes):
        host = host.decode('ascii')
    if str(host).lower() == 'localhost':
        return True
    try:
        return ipaddress.ip_address(str(host)).is_loopback
    except ValueError:
        return False


_lookup = socket.getaddrinfo
_connect = socket.socket.connect
_connect_ex = socket.socket.connect_ex
_sendto = socket.socket.sendto


def require_local(address):
    if isinstance(address, tuple) and not local(address[0]):
        raise OSError('Offline regression blocked external network; use --online explicitly: ' + str(address[0]))


def lookup(host, *args, **kwargs):
    if not local(host):
        raise OSError('Offline regression blocked DNS: ' + str(host))
    return _lookup(host, *args, **kwargs)


def connect(sock, address):
    require_local(address)
    return _connect(sock, address)


def connect_ex(sock, address):
    require_local(address)
    return _connect_ex(sock, address)


def sendto(sock, data, *args):
    require_local(args[-1])
    return _sendto(sock, data, *args)


socket.getaddrinfo = lookup
socket.socket.connect = connect
socket.socket.connect_ex = connect_ex
socket.socket.sendto = sendto
